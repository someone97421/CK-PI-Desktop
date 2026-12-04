import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const require = createRequire(import.meta.url);
const { createConnector } = require("../mcp/index.cjs");
const { createRemoteServer } = require("../server/index.cjs");
const codexBin = process.env.PI_TEST_CODEX_BIN || "/opt/homebrew/bin/codex";
const serverName = "pi_remote_regression";
const writeArgs = { sessionId: "mock-session", title: "来自 Codex 的测试标题" };

function startCodex(directory, key) {
  const child = spawn(codexBin, ["app-server", "--stdio"], {
    cwd: directory,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH, HOME: directory, CODEX_HOME: directory, TMPDIR: join(directory, "tmp"),
      PI_TEST_MCP_KEY: key,
      HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "127.0.0.1,localhost", OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
    },
  });
  const pending = new Map();
  let nextId = 0;
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const failPending = (error) => {
    for (const finish of pending.values()) finish(error);
  };
  child.once("error", failPending);
  child.stdin.on("error", failPending);
  child.once("close", (code, signal) => failPending(new Error(`Codex 提前退出（${code ?? signal}）`)));
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) pending.get(message.id)?.(null, message);
  });
  return {
    notify(method) { child.stdin.write(`${JSON.stringify({ method })}\n`); },
    request(method, params) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const finish = (error, response) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(error);
          else resolve(response);
        };
        const timer = setTimeout(() => finish(new Error(`Codex 请求超时：${method}`)), 4000);
        pending.set(id, finish);
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    async stop() {
      child.kill();
      const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
      try { await closed; } finally { clearTimeout(timer); lines.close(); }
    },
  };
}

function resultOf(response) {
  assert.ifError(response.error?.message);
  return response.result;
}

test("真实 Codex 通过 Key 获取 MCP 工具目录并直接调用，权限变化和撤销即时生效", { timeout: 25000 }, async (context) => {
  try { await access(codexBin, constants.X_OK); }
  catch (error) {
    if (process.env.PI_TEST_CODEX_BIN || error.code !== "ENOENT") throw error;
    context.skip("本机未安装默认路径的 Codex，另可设置 PI_TEST_CODEX_BIN");
    return;
  }
  assert.ok(process.env.PI_SCRATCH_DIR, "PI_SCRATCH_DIR 必须设置");
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "lan-mcp-codex-"));
  const rendererDir = join(directory, "renderer");
  let codex;
  let server;
  let connector;
  context.after(async () => {
    try {
      try { await codex?.stop(); } finally {
        try { await connector?.close(); } finally { await server?.stop(); }
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  await mkdir(rendererDir);
  await mkdir(join(directory, "tmp"));
  await writeFile(join(rendererDir, "index.html"), "<!doctype html><title>Codex MCP 回归</title>");
  const calls = [];
  const observations = [];
  let stored;
  connector = createConnector({
    config: { enabled: true },
    getPort: () => server.getStatus().port,
    desktop: {
      async invoke({ operation, args }) {
        assert.equal(operation, "connector/call");
        calls.push(args);
        if (args[0] === "list_projects") return [{ id: "mock-project", name: "内存测试项目" }];
        if (args[0] === "rename_session") return { id: args[1].sessionId, title: args[1].title };
        assert.fail(`未预期的宿主工具：${args[0]}`);
      },
    },
    credentials: { read: () => stored, write: (value) => { stored = value; } },
  });
  let key;
  server = createRemoteServer({
    dataDir: directory, rendererDir,
    mcp: {
      wantsLan: () => connector.wantsLan(),
      handle(req, res, url) {
        if (url.pathname === "/mcp") {
          const authenticated = req.headers.authorization === `Bearer ${key}`;
          res.once("finish", () => observations.push({ authenticated, status: res.statusCode }));
        }
        return connector.handle(req, res, url);
      },
    },
  });
  const { port } = await server.start({ port: 0, remoteAccess: false });
  const origin = `http://127.0.0.1:${port}`;
  const { status } = await connector.panel("mcp.key.create", { name: "Codex MCP test" });
  const [credential] = status.keys;
  const { id } = credential;
  key = credential.key;
  await writeFile(join(directory, "config.toml"), `cli_auth_credentials_store = "file"
mcp_oauth_credentials_store = "file"
[mcp_servers.${serverName}]
url = "${origin}/mcp"
bearer_token_env_var = "PI_TEST_MCP_KEY"
startup_timeout_sec = 2
tool_timeout_sec = 2
`);
  codex = startCodex(directory, key);
  const initialized = resultOf(await codex.request("initialize", {
    clientInfo: { name: "pi_mcp_regression", title: "PI MCP 回归", version: "1" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  }));
  assert.match(initialized.userAgent, /^pi_mcp_regression\/\d+\./);
  codex.notify("initialized");

  async function catalog() {
    const response = await codex.request("mcpServerStatus/list", { serverName });
    const found = resultOf(response).data.find(({ name }) => name === serverName);
    assert.ok(found, "Codex 未返回测试连接器");
    assert.equal(found.httpOrigin, origin);
    return found;
  }
  async function thread() {
    const reply = await codex.request("thread/start", { ephemeral: true, cwd: directory });
    return resultOf(reply).thread.id;
  }
  const call = (threadId, tool, args) => codex.request("mcpServer/tool/call", { threadId, server: serverName, tool, arguments: args });
  async function assertCatalog(writable) {
    const found = await catalog();
    assert.equal(found.toolsError, null);
    assert.equal(found.tools.list_projects.name, "list_projects");
    assert.equal(Boolean(found.tools.rename_session), writable);
  }
  function assertDenied(response) {
    assert.ok(response.error || response.result?.isError === true, "Codex 错误地报告工具调用成功");
  }

  await assertCatalog(false);
  assert.ok(observations.some(({ authenticated, status }) => authenticated && status === 200));
  const initial = await thread();
  const read = resultOf(await call(initial, "list_projects", {}));
  assert.deepEqual(read.structuredContent, { result: [{ id: "mock-project", name: "内存测试项目" }] });
  assertDenied(await call(initial, "rename_session", writeArgs));
  assert.equal(calls.length, 1);

  await connector.panel("mcp.key.update", { id, permissions: { messages: true } });
  await assertCatalog(true);
  const writable = await thread();
  const renamed = resultOf(await call(writable, "rename_session", writeArgs));
  assert.deepEqual(renamed.structuredContent, { id: writeArgs.sessionId, title: writeArgs.title });
  assert.deepEqual(calls, [["list_projects", {}, id], ["rename_session", writeArgs, id]]);

  await connector.panel("mcp.key.update", { id, permissions: { messages: false } });
  assertDenied(await call(writable, "rename_session", writeArgs));
  await assertCatalog(false);
  const downgraded = await thread();
  assertDenied(await call(downgraded, "rename_session", writeArgs));
  const beforeRevocation = observations.length;
  await connector.panel("mcp.key.revoke", { id });
  assertDenied(await call(downgraded, "list_projects", {}));
  assert.equal(calls.length, 2);
  assert.ok(observations.slice(beforeRevocation).some(({ authenticated, status }) => authenticated && status === 401));
});
