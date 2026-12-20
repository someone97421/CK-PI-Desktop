"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

// 命令参数只来自包内的固定命令，路径用 cwd 传递，兼容空格和 Windows 的 .cmd 启动器。
function run(command, args, cwd = __dirname) {
  const windows = process.platform === "win32";
  const output = execFileSync(windows ? process.env.ComSpec || "cmd.exe" : command,
    windows ? ["/d", "/c", command, ...args] : args,
    { cwd, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  if (args.includes("--json")) return JSON.parse(output);
  process.stdout.write(output);
}

function install() {
  const target = process.argv[2];
  if (!["antigravity", "codex"].includes(target)) throw new Error("用法：node install.cjs antigravity 或 node install.cjs codex");
  const source = path.join(__dirname, "plugins", "canvas-bridge");
  const { name, version } = require(path.join(source, "plugin.json"));
  let installed;
  if (target === "antigravity") {
    run("agy", ["plugin", "install", "./plugins/canvas-bridge"]);
    installed = run("agy", ["plugin", "list", "--json"]).find(item => item.name === name);
    if (!installed?.mcpServers?.includes("canvas") || !installed.skills?.includes("canvas")) {
      throw new Error("Antigravity 未识别到完整的画布 MCP 和 Skill");
    }
  } else {
    // Codex 保留本地市场路径，不让安装依赖下载目录或临时解压目录。
    const root = path.join(os.homedir(), ".canvas-bridge", "marketplace");
    const market = require("./marketplace.json");
    const current = run("codex", ["plugin", "marketplace", "list", "--json"]).marketplaces.find(item => item.name === market.name);
    if (current && path.resolve(current.root) !== root) {
      throw new Error(`已注册同名市场 ${current.root}，请先确认是否要切换到分发版。未修改原市场。`);
    }
    const metadata = path.join(root, ".agents", "plugins");
    fs.mkdirSync(metadata, { recursive: true });
    fs.cpSync(source, path.join(root, "plugins", "canvas-bridge"), { recursive: true });
    fs.copyFileSync(path.join(__dirname, "marketplace.json"), path.join(metadata, "marketplace.json"));
    if (!current) run("codex", ["plugin", "marketplace", "add", "."], root);
    run("codex", ["plugin", "add", "canvas-bridge@this-is-a-canvas"], root);
    installed = run("codex", ["plugin", "list", "--marketplace", "this-is-a-canvas", "--json"], root)
      .installed.find(item => item.name === name);
  }
  if (!installed?.enabled || installed.version !== version) throw new Error(`未确认 ${name} ${version} 已启用，请检查客户端插件列表。`);
  console.log(`${target} 已安装并启用 ${name} ${version}。重载客户端后，在新对话中说「打开画布」。`);
}

try { install(); }
catch (error) {
  console.error("安装未完成：" + (error.code === "ENOENT" ? `找不到命令或文件：${error.path}。请检查解压目录和客户端 CLI。` : error.message));
  process.exitCode = 1;
}
