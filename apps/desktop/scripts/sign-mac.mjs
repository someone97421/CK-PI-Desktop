import { execFileSync } from "node:child_process";
import { signAsync } from "@electron/osx-sign";

// 自签证书不在系统信任链中，builder 的自动发现会忽略它。配置中的「-」仅让
// builder 调用此钩子，实际签名始终使用同一张证书的公开指纹，不能按名称猜选。
const identity = "00DBBA864BA0DDA281706D921AE75CD42DDE70A3";

export async function sign(options) {
  console.log(`macOS 固定签名：CK PI Desktop Code Signing (${identity})`);
  await signAsync({ ...options, identity, identityValidation: false });
  execFileSync("/usr/bin/codesign", [
    "--verify", "--strict", `-R=certificate leaf = H"${identity}"`, options.app,
  ]);
}
