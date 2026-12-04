import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

type ProjectGitKind = "git_status" | "git_diff" | "git_log";

const sandbox = "/usr/bin/sandbox-exec";
// /usr/bin/git 是 Xcode 启动器，不是 Git 本体。
const git = "/Library/Developer/CommandLineTools/usr/bin/git";
const profile = String.raw`(version 1)
(deny default)
(deny network* file-write* process-fork)
(allow process-exec (literal (param "SYSTEM_GIT")))
(allow file-read* file-map-executable
  (literal (param "SYSTEM_GIT"))
  (subpath "/usr/lib" "/System/Library/Frameworks" "/System/Library/PrivateFrameworks"
           "/System/Library/dyld" "/System/Cryptexes/OS/System/Library/dyld"
           "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld"))
(allow sysctl-read (sysctl-name "hw.ncpu" "hw.logicalcpu" "hw.activecpu"))
(allow file-read* (literal "/dev/null"))
(allow file-read-metadata (subpath (param "PROJECT_ROOT")))
(allow file-read*
  (require-all (subpath (param "PROJECT_ROOT"))
               (require-any (vnode-type DIRECTORY) (vnode-type REGULAR-FILE) (vnode-type SYMLINK))))
(deny file-read* (subpath (param "DATA_DIR") (string-append "/System/Volumes/Data" (param "DATA_DIR"))))
(deny file-read*
  (regex #"/[.]([sS][sS][hH]|[aA][wW][sS]|[gG][nN][uU][pP][gG]|[kK][uU][bB][eE]|[dD][oO][cC][kK][eE][rR]|[pP][iI](-[dD][eE][sS][kK][tT][oO][pP])?)(/|$)"
         #"/[.]([eE][nN][vV]([.][^/]*)?|[nN][pP][mM][rR][cC]|[nN][eE][tT][rR][cC]|[pP][yY][pP][iI][rR][cC]|[gG][iI][tT]-[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS])(/|$)"
         #"/[iI][dD]_([rR][sS][aA]|[dD][sS][aA]|[eE][cC][dD][sS][aA]|[eE][dD]25519)[^/]*(/|$)"
         #"/[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS][.][jJ][sS][oO][nN](/|$)"
         #"[.]([pP][eE][mM]|[kK][eE][yY]|[pP]12|[pP][fF][xX]|[kK][eE][yY][sS][tT][oO][rR][eE])(/|$)"))
(deny file-read*
  (require-all (regex #"/[.][gG][iI][tT](/|$)") (require-not (subpath (param "PROJECT_GIT"))))
  (literal (string-append (param "PROJECT_GIT") "/commondir")
           (string-append (param "PROJECT_GIT") "/gitdir")
           (string-append (param "PROJECT_GIT") "/objects/info/alternates")))
(deny file-read-data
  (require-all (literal (param "PROJECT_GIT")) (require-not (vnode-type DIRECTORY))))`;

const operations = {
  git_status: ["status", "--porcelain=v1", "--no-branch", "--no-show-stash", "--untracked-files=normal", "--ignore-submodules=all", "--no-renames"],
  git_diff: ["diff", "--shortstat", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames"],
  git_log: ["log", "--max-count=20", "--format=%h%x20%as", "--no-patch", "--no-color", "--no-decorate", "--no-notes", "--no-show-signature", "--no-follow"],
} satisfies Record<ProjectGitKind, string[]>;

const fail = (code: "FORBIDDEN" | "INVALID_PARAMS" | "NOT_FOUND" | "UNSUPPORTED", message: string): never => {
  throw Object.assign(new Error(message), { code });
};
const unsupported = () => fail("UNSUPPORTED", "未找到可受限运行的 macOS 系统 Git");
const forbidden = () => fail("FORBIDDEN", "不允许为此路径读取项目 Git 信息");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function trustedProgram(path: string) {
  try {
    for (let entry = path; ; entry = dirname(entry)) {
      const info = await lstat(entry);
      if (info.uid !== 0 || (info.mode & 0o022) || !(entry === path ? info.isFile() : info.isDirectory())) return unsupported();
      const writable = await access(entry, constants.W_OK).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS") return false;
        throw error;
      });
      if (writable) return unsupported();
      if (entry === "/") break;
    }
    await access(path, constants.X_OK);
  } catch {
    return unsupported();
  }
}

async function pathEntry(path: string) {
  return lstat(path).catch((error: unknown) => isMissing(error) ? undefined : forbidden());
}

const macPathKey = (path: string) => path.normalize("NFKC").toLowerCase().replace(/^\/system\/volumes\/data(?=\/|$)/, "") || "/";
const within = (parent: string, child: string) => parent === child || parent === "/" || child.startsWith(`${parent}/`);
const sensitivePath = /\/(?:[.]git|[.](?:ssh|aws|gnupg|kube|docker|pi|pi-desktop|npmrc|netrc|pypirc|git-credentials)|[.]env(?:[.][^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|credentials[.]json|[^/]*[.](?:pem|key|p12|pfx|keystore))(?:\/|$)/;

export async function prepareProjectGit(root: string, dataDir: string, kind: ProjectGitKind): Promise<{
  program: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
}> {
  if (process.platform !== "darwin") return unsupported();
  if (!Object.hasOwn(operations, kind)) return fail("INVALID_PARAMS", "无效的项目 Git 操作");
  if (!isAbsolute(root) || !isAbsolute(dataDir)) return forbidden();

  const cwd = await realpath(root).catch((error: unknown) => isMissing(error)
    ? fail("NOT_FOUND", "项目目录不存在") : forbidden());
  // The registry stores the canonical path. Do not follow a later replacement of that root.
  if (root !== cwd) return forbidden();
  const [data, home] = await Promise.all([
    realpath(dataDir).catch(forbidden),
    realpath(userInfo().homedir).catch(forbidden),
  ]);
  const projectKey = macPathKey(cwd);
  const dataKey = macPathKey(data);
  const homeKey = macPathKey(home);
  if (within(projectKey, homeKey) || within(projectKey, dataKey) || within(dataKey, projectKey) ||
      within(`${homeKey}/library`, projectKey) || within("/private/var/root", projectKey) ||
      /^\/users(?:\/[^/]+)?$|^\/users\/[^/]+\/library(?:\/|$)|^\/volumes$|^\/(?:system|usr|dev|private\/etc|private\/var\/db)(?:\/|$)/.test(projectKey) ||
      sensitivePath.test(projectKey)) return forbidden();

  const rootInfo = await pathEntry(cwd);
  const parentInfo = await stat(dirname(cwd)).catch(forbidden);
  if (!rootInfo?.isDirectory() || rootInfo.dev !== parentInfo.dev) return forbidden();
  for (let parent = dirname(cwd); ; parent = dirname(parent)) {
    if (await pathEntry(join(parent, ".git"))) return forbidden();
    if (parent === "/") break;
  }

  const gitDir = join(cwd, ".git");
  const gitInfo = await pathEntry(gitDir);
  if (!gitInfo) return fail("NOT_FOUND", "项目根没有独立的 Git 仓库");
  if (!gitInfo.isDirectory() || gitInfo.dev !== rootInfo.dev) return forbidden();
  const [head, objects, common, backlink] = await Promise.all([
    pathEntry(join(gitDir, "HEAD")), pathEntry(join(gitDir, "objects")),
    pathEntry(join(gitDir, "commondir")), pathEntry(join(gitDir, "gitdir")),
  ]);
  if (!head?.isFile() || !objects?.isDirectory() || objects.dev !== rootInfo.dev || common || backlink) return forbidden();
  const objectsInfo = await pathEntry(join(gitDir, "objects/info"));
  if (objectsInfo && (!objectsInfo.isDirectory() || objectsInfo.dev !== rootInfo.dev ||
      await pathEntry(join(gitDir, "objects/info/alternates")))) return forbidden();
  await Promise.all([trustedProgram(sandbox), trustedProgram(git)]);

  return {
    program: sandbox,
    cwd,
    args: ["-D", `PROJECT_ROOT=${cwd}`, "-D", `PROJECT_GIT=${gitDir}`, "-D", `DATA_DIR=${data}`, "-D", `SYSTEM_GIT=${git}`,
      "-p", profile, git, "--no-pager", "--git-dir=.git", "--work-tree=.",
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit",
      "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null", "-c", "color.ui=false", "-c", "submodule.recurse=false",
      ...operations[kind], "--"],
    env: {
      HOME: "/var/empty", XDG_CONFIG_HOME: "/var/empty", PATH: "/var/empty", LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
      GIT_COMMON_DIR: ".git", GIT_EXEC_PATH: "/var/empty", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1",
    },
  };
}
