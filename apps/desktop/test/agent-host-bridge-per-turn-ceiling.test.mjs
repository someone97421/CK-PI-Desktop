import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge, DESKTOP_PRINCIPAL } = await import("../electron/main/agent-host-bridge.ts");
const { IPC } = await import("@pi-desktop/shared");

const remoteController = { subject: "remote-controller", roles: ["controller"], pairedDevice: false };

function fixture({ sessionPermissionMode = "auto", busy = false } = {}) {
  const prompts = [];
  const pushed = [];
  const host = {
    async call(method, params) {
      if (method === "session.get") {
        return { session: { id: params.id, mode: "agent", permissionMode: sessionPermissionMode } };
      }
      if (method === "settings.get") return { defaultPermissionMode: "auto" };
      if (method === "session.queuePush") {
        pushed.push(params);
        return {};
      }
      throw new Error(`unexpected host call: ${method}`);
    },
  };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => busy,
    log: () => undefined,
    async invoke(channel, [request, submittedAt, expectedPermissionMode]) {
      assert.equal(channel, IPC.invoke.agentPrompt);
      prompts.push({ request, submittedAt, expectedPermissionMode });
      return { accepted: true, turnId: `runtime-${prompts.length}` };
    },
  });
  return { bridge, prompts, pushed };
}

function start(bridge, principal, admission) {
  return bridge.agentHost.startTurn(principal, {
    sessionId: "s1",
    admission,
    input: { text: "hi" },
    context: { requestId: "req-1" },
  });
}

test("the Desktop principal lets local turns follow live session permissions", async () => {
  const { bridge, prompts } = fixture();
  const result = await start(bridge, DESKTOP_PRINCIPAL);
  assert.equal(result.turn.effectivePermissionMode, "auto");
  assert.deepEqual(prompts, [{
    request: { sessionId: "s1", content: "hi" },
    submittedAt: undefined,
    expectedPermissionMode: undefined,
  }]);
});

for (const sessionPermissionMode of ["auto", "inherit"]) {
  test(`an unpaired controller sends a durable ceiling through prompt IPC (${sessionPermissionMode})`, async () => {
    const { bridge, prompts } = fixture({ sessionPermissionMode });
    const result = await start(bridge, remoteController);
    assert.equal(result.turn.effectivePermissionMode, "ask");
    assert.deepEqual(prompts, [{
      request: { sessionId: "s1", content: "hi", permissionMode: "ask" },
      submittedAt: undefined,
      expectedPermissionMode: undefined,
    }]);
  });
}

test("a queued unpaired controller keeps the durable permission ceiling", async () => {
  const { bridge, prompts, pushed } = fixture({ busy: true });
  const result = await start(bridge, remoteController, "queue");
  assert.equal(result.turn.status, "queued");
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].permissionMode, "ask");
  assert.equal(pushed[0].permissionCeiling, "ask");
  assert.deepEqual(prompts, []);
});

test("the fork LAN plugin's renderer queue uses the Desktop principal", async () => {
  const { bridge, prompts, pushed } = fixture({ busy: true });
  await bridge.queue.push({ sessionId: "s1", content: "hi" });
  assert.equal(DESKTOP_PRINCIPAL.pairedDevice, true);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].principal, DESKTOP_PRINCIPAL.subject);
  assert.equal(pushed[0].permissionMode, "auto");
  assert.equal(Object.hasOwn(pushed[0], "permissionCeiling"), false);
  assert.deepEqual(prompts, []);
});

test("插件回报只能由主进程对象标记，忙碌时不进入用户队列", async () => {
  const { pluginDelivery } = await import("../electron/main/runtime/plugin-tasks.ts");
  const delivery = { pluginId: "test.plugin", sessionId: "s1", report: { text: "任务完成", images: [{ data: "private" }] } };
  const { bridge, prompts } = fixture();
  await bridge.startPluginContinuation(delivery);
  const { request } = prompts[0];
  assert.equal(pluginDelivery(request), delivery);
  assert.equal(pluginDelivery({ ...request }), undefined);
  assert.match(request.content, /任务完成/);
  assert.doesNotMatch(JSON.stringify(request), /private/);
  const busy = fixture({ busy: true });
  await assert.rejects(busy.bridge.startPluginContinuation(delivery), { code: "AGENT_BUSY" });
  assert.deepEqual(busy.pushed, []);
  assert.deepEqual(busy.prompts, []);
});
