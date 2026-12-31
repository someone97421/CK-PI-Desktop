import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge, DESKTOP_PRINCIPAL, PROMOTED_PROMPT } = await import("../electron/main/agent-host-bridge.ts");
const { IPC } = await import("@pi-desktop/shared");

const remoteController = { subject: "remote-controller", roles: ["controller"], pairedDevice: false };

function fixture({ sessionPermissionMode = "auto", busy = false, queueEntries = [] } = {}) {
  const prompts = [];
  const dispatched = Promise.withResolvers();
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
      if (method === "permissions.pending") return { requests: [] };
      if (method === "session.queueList") return { entries: queueEntries };
      if (method === "session.queueRemove") return { removed: true };
      if (method === "session.queuePrioritize") return {};
      if (method === "session.queueSteerAttempt") return { updated: true };
      throw new Error(`unexpected host call: ${method}`);
    },
  };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => busy,
    log: () => undefined,
    async invoke(channel, [request, submittedAt, expectedPermissionMode]) {
      prompts.push({ channel, request, submittedAt, expectedPermissionMode });
      dispatched.resolve();
      return { accepted: true, turnId: `runtime-${prompts.length}` };
    },
  });
  return { bridge, prompts, pushed, dispatched: dispatched.promise, setBusy: value => { busy = value; } };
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
    channel: IPC.invoke.agentPrompt,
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
      channel: IPC.invoke.agentPrompt,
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

test("explicit targets survive direct, queued and promoted dispatch but not serialization", async () => {
  const { markComposerReferences } = await import("../electron/main/session-references.ts");
  const { COMPOSER_REFERENCES } = await import("@pi-desktop/agent-host");
  for (const route of ["direct", "queued", "steer"]) {
    for (const user of [true, false]) {
      const { bridge, prompts, pushed, setBusy, dispatched } = fixture({ sessionPermissionMode: "ask" });
      if (route === "steer") await start(bridge, DESKTOP_PRINCIPAL);
      if (route === "queued") setBusy(true);
      const draft = { sessionId: "s1", content: "pi-desktop://session/other", composerInputTargets: ["other"], immediateSend: route === "steer" };
      if (user) markComposerReferences(draft);
      await bridge.queue.push(draft);
      if (route === "queued") {
        assert.equal(prompts.length, 0);
        assert.equal(pushed[0][COMPOSER_REFERENCES], undefined);
        setBusy(false);
        bridge.agentHost.kick("s1");
        await dispatched;
      }
      const { channel, request } = prompts.at(-1);
      assert.equal(channel, route === "steer" ? IPC.invoke.agentSteer : IPC.invoke.agentPrompt);
      assert.deepEqual(request[COMPOSER_REFERENCES], user ? ["other"] : undefined);
      assert.equal(JSON.parse(JSON.stringify(request))[COMPOSER_REFERENCES], undefined);
    }
  }
});

test("restoring a queued reference reports the missing excerpt, not a fresh read", async () => {
  const { markComposerReferences, withReferenceStatus, resolveSessionReferences } = await import("../electron/main/session-references.ts");
  const first = fixture({ sessionPermissionMode: "ask" });
  first.setBusy(true);
  const draft = { sessionId: "s1", content: "pi-desktop://session/other", composerInputTargets: ["other"] };
  markComposerReferences(draft);
  await first.bridge.queue.push(draft);
  const restored = fixture({ sessionPermissionMode: "ask", queueEntries: structuredClone(first.pushed) });
  await restored.bridge.attach("s1");
  await restored.dispatched;
  const { request } = restored.prompts[0];
  const methods = [];
  const host = { async call(method) {
    methods.push(method);
    if (method === "project.groups.list") return { groups: ["/a", "/b"].map(path => ({ roots: [{ path }] })) };
    return { session: { id: "other", projectPath: "/b", messages: [{ content: "private" }] } };
  } };
  const result = await resolveSessionReferences({ host, logger: { app() {} }, projectPath: "/a", ...request });
  assert.deepEqual(result, []);
  assert.ok(!methods.includes("session.get"));
  assert.match(withReferenceStatus(request.content, request, result), /session_reference_unavailable/);
});

test("manual compaction holds ordinary and immediate drafts through checkpoint release", async () => {
  const { bridge, prompts, dispatched } = fixture({ sessionPermissionMode: "ask" });
  const release = bridge.queue.holdForCompaction("s1");
  await bridge.queue.push({ sessionId: "s1", content: "later" });
  await bridge.queue.push({ sessionId: "s1", content: "first", immediateSend: true });
  bridge.ingest({ sessionId: "s1", ts: 1, event: { type: "compaction_end", reason: "manual", ok: true, willRetry: false } });
  assert.deepEqual(bridge.queue.list("s1").map(row => row.content), ["first", "later"]);
  assert.deepEqual(prompts, []);
  release();
  await dispatched;
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].request.content, "first");
  assert.equal(prompts[0].request[PROMOTED_PROMPT], true);
  assert.deepEqual(bridge.queue.list("s1").map(row => row.content), ["later"]);
});

test("only a promoted draft opens a prompt with the internal quiet-window marker", async () => {
  for (const immediateSend of [false, true]) {
    const { bridge, prompts } = fixture({ sessionPermissionMode: "ask" });
    await bridge.queue.push({ sessionId: "s1", content: "draft", immediateSend });
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].channel, IPC.invoke.agentPrompt);
    assert.equal(prompts[0].request[PROMOTED_PROMPT], immediateSend || undefined);
    assert.equal(prompts[0].request.permissionMode, undefined);
  }
});

test("a Goal send-now push keeps its priority and still runs Goal acceptance", async () => {
  const { bridge, prompts, setBusy } = fixture({ sessionPermissionMode: "ask" });
  setBusy(true);
  let accepted = 0;
  const entry = await bridge.queue.push({
    sessionId: "s1",
    content: "goal now",
    startGoal: true,
    immediateSend: true,
  }, async () => {
    accepted += 1;
  });
  assert.equal(entry.priority, 1);
  assert.equal(accepted, 1);
  assert.equal(prompts.length, 0, "a busy session keeps the promoted Goal queued");
});
