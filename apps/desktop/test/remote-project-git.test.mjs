import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 静态检查：不启动 Git、sandbox-exec，也不访问真实仓库。
const source = readFileSync(new URL("../electron/main/remote-project-git.ts", import.meta.url), "utf8");

test("只使用 macOS 受保护的原生 Git，且没有子进程启动或回退", () => {
  assert.match(source, /process\.platform !== "darwin"\) return unsupported\(\)/);
  assert.match(source, /fail\("UNSUPPORTED"/);
  assert.match(source, /const sandbox = "\/usr\/bin\/sandbox-exec"/);
  assert.match(source, /const git = "\/Library\/Developer\/CommandLineTools\/usr\/bin\/git"/);
  assert.match(source, /trustedProgram\(sandbox\), trustedProgram\(git\)/);
  assert.match(source, /lstat\(entry\)[\s\S]*info\.uid !== 0 \|\| \(info\.mode & 0o022\)/);
  assert.match(source, /access\(entry, constants\.W_OK\)/);
  assert.match(source, /access\(path, constants\.X_OK\)/);
  assert.doesNotMatch(source, /child_process|process\.env|shell\s*:/);
});

test("项目路径只通过独立 -D 参数进入默认拒绝的沙箱", () => {
  const profile = source.match(/const profile = String\.raw`([^`]+)`/)?.[1];
  assert.ok(profile);
  assert.doesNotMatch(profile, /\$\{/);
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /\(deny network\* file-write\* process-fork\)/);
  assert.match(profile, /\(allow process-exec \(literal \(param "SYSTEM_GIT"\)\)\)/);
  assert.match(profile, /\(subpath \(param "PROJECT_ROOT"\)\)/);
  assert.match(profile, /\(deny file-read\* \(subpath \(param "DATA_DIR"\)/);
  assert.match(source, /"-D", `PROJECT_ROOT=\$\{cwd\}`/);
  assert.match(source, /"-D", `DATA_DIR=\$\{data\}`/);
  assert.match(source, /"-p", profile, git/);
});

test("拒绝 home、挂载根、数据目录重叠以及嵌套或重定向的 Git 元数据", () => {
  assert.match(source, /realpath\(root\)/);
  assert.match(source, /realpath\(dataDir\)/);
  assert.match(source, /within\(projectKey, homeKey\)/);
  assert.match(source, /within\(projectKey, dataKey\) \|\| within\(dataKey, projectKey\)/);
  assert.match(source, /sensitivePath\.test\(projectKey\)/);
  assert.match(source, /rootInfo\.dev !== parentInfo\.dev/);
  assert.match(source, /for \(let parent = dirname\(cwd\);[\s\S]*?pathEntry\(join\(parent, "\.git"\)\)/);
  assert.match(source, /gitInfo = await pathEntry\(gitDir\)[\s\S]*?!gitInfo\.isDirectory\(\)/);
  for (const redirect of ["commondir", "gitdir", "objects/info/alternates"]) {
    assert.ok(source.includes(`pathEntry(join(gitDir, "${redirect}"))`));
    assert.ok(source.includes(`(string-append (param "PROJECT_GIT") "/${redirect}")`));
  }
  assert.match(source, /"--git-dir=\.git", "--work-tree=\."/);
});

test("三种命令只输出固定视图，且不继承主进程环境", () => {
  const operation = (name) => source.match(new RegExp(`^  ${name}: \\[([^\\n]+)\\],$`, "m"))?.[1];
  const status = operation("git_status");
  const diff = operation("git_diff");
  const log = operation("git_log");
  assert.match(status, /^"status", "--porcelain=v1"/);
  assert.doesNotMatch(status, /"(?:-z|--branch)"/);
  assert.match(diff, /^"diff", "--shortstat", "--no-color", "--no-ext-diff", "--no-textconv"/);
  assert.match(log, /"--format=%h%x20%as", "--no-patch", "--no-color", "--no-decorate", "--no-notes", "--no-show-signature"/);
  assert.match(source, /Object\.hasOwn\(operations, kind\)/);
  assert.match(source, /\.\.\.operations\[kind\], "--"\]/);
  for (const safeguard of ["--no-pager", "core.hooksPath=/dev/null", "core.fsmonitor=false", "submodule.recurse=false"]) {
    assert.ok(source.includes(`"${safeguard}"`));
  }
  for (const setting of ['LC_ALL: "C"', 'GIT_CONFIG_NOSYSTEM: "1"', 'GIT_CONFIG_GLOBAL: "/dev/null"',
    'GIT_OPTIONAL_LOCKS: "0"', 'GIT_TERMINAL_PROMPT: "0"', 'GIT_NO_LAZY_FETCH: "1"', 'GIT_ALLOW_PROTOCOL: ""']) {
    assert.ok(source.includes(setting));
  }
});
