import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signAsync } from "@electron/osx-sign";

// 自签证书不在系统信任链中，builder 的自动发现会忽略它。配置中的「-」仅让
// builder 调用此钩子，实际签名始终使用同一张证书的公开指纹，不能按名称猜选。
const identity = "00DBBA864BA0DDA281706D921AE75CD42DDE70A3";

// 自签应用的钥匙串授权按 CDHash 区分。助手只随自身源码、架构或证书变化，
// 不带桌面版本，也不继承 Electron 的权限；复用前检查签名和对应的源码标识。
function installCredentialHelper(app) {
  const { appId, slug } = JSON.parse(readFileSync(new URL("../../../app-branding.json", import.meta.url), "utf8"));
  const source = fileURLToPath(new URL("../native/remote-credentials.swift", import.meta.url));
  const arch = execFileSync("/usr/bin/lipo", ["-archs", join(app, "Contents/MacOS", slug)], { encoding: "utf8" }).trim();
  const code = readFileSync(source, "utf8");
  if (!code.includes(`identifier "${appId}" and certificate leaf = H"${identity}"`)) {
    throw new Error("远控凭据助手与桌面签名身份不一致");
  }
  const hash = createHash("sha256").update(code).update(arch).update(identity).digest("hex");
  const id = `${appId}.remote-credentials.${hash}`;
  const cache = join(homedir(), "Library/Caches", appId, "signing", id);
  const helper = resolve(app, "Contents/Helpers/ck-remote-credentials");
  mkdirSync(dirname(helper), { recursive: true });
  const verify = () => execFileSync("/usr/bin/codesign", ["--verify", "--strict", `-R=identifier "${id}" and certificate leaf = H"${identity}"`, helper]);
  if (existsSync(cache)) {
    copyFileSync(cache, helper);
    try { verify(); return helper; }
    catch {
      console.warn("远控凭据助手缓存签名无效，重新编译");
      rmSync(helper);
    }
  }
  execFileSync("/usr/bin/xcrun", ["swiftc", "-O", "-whole-module-optimization", "-module-name", "CKRemoteCredentials",
    "-target", `${arch}-apple-macos12`, source, "-o", helper], { stdio: "inherit" });
  execFileSync("/usr/bin/codesign", ["--force", "--sign", identity, "--identifier", id,
    "--options", "runtime", "--timestamp=none", helper]);
  verify();
  mkdirSync(dirname(cache), { recursive: true });
  const temporary = `${cache}.${randomUUID()}`;
  try {
    copyFileSync(helper, temporary);
    renameSync(temporary, cache);
  } finally { rmSync(temporary, { force: true }); }
  return helper;
}

export async function sign(options) {
  console.log(`macOS 固定签名：CK PI Desktop Code Signing (${identity})`);
  const helper = installCredentialHelper(options.app);
  const signedHelper = readFileSync(helper);
  // osx-sign 1.3.3 会丢弃数组形式的 ignore，需合并成一个回调。
  const ignore = (file) => resolve(file) === helper || options.ignore?.(file);
  await signAsync({ ...options, identity, identityValidation: false, ignore });
  if (!readFileSync(helper).equals(signedHelper)) throw new Error("主程序签名意外改变了远控凭据助手");
  execFileSync("/usr/bin/codesign", [
    "--verify", "--strict", `-R=certificate leaf = H"${identity}"`, options.app,
  ]);
}
