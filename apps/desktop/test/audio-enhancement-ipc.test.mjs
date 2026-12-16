import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { builtinModeRuns } from "./helpers/builtin-mode-runs.mjs";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { IPC, formatPromptPathText } = await import("@pi-desktop/shared");

const summary = { audioId: "audio_example", text: "先有人声，随后是独奏", providerId: "aux", modelId: "listen", promptHash: "hash", createdAt: "now" };
async function fixture(t, fail = false) {
  const dataDir = await mkdtemp(join(tmpdir(), "audio-ipc-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const path = join(dataDir, "pi-voice-5000.wav");
  await writeFile(path, "audio");
  const handlers = new Map(), calls = [], statuses = [];
  const request = { sessionId: "session", content: `听 ${formatPromptPathText(path)}`,
    attachments: [{ kind: "file", name: "pi-voice-5000.wav", path, mimeType: "audio/wav" }] };
  const host = { async call(method, params) {
    if (method === "settings.get") return {};
    if (method === "session.get") return { session: { id: "session", projectPath: dataDir, messages: [] } };
    if (method === "session.beginTurn") return { turnId: "turn" };
    if (method === "session.appendMessage") { calls.push([method, params]); return {}; }
    assert.fail(method);
  } };
  const sidecar = { setProjectInstructionRoot() {}, async call(method, params) {
    if (method === "agent.steeringContext") return { projectPath: dataDir, supportsVision: false, enhanceAudio: true };
    calls.push([method, params]);
    if (method === "agent.prepareAudio") {
      if (fail) throw new Error("音频理解失败");
      return [summary];
    }
    return { accepted: true, turnId: "turn" };
  } };
  registerAgentIpc({
    dataDir, modeRuns: builtinModeRuns, registrar: { handle: (id, handler) => handlers.set(id, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => null, isTurnDispatchable: () => true,
    logger: { app() {} }, activeTurns: new Map(), activeTurnUsages: new Map(), recordTurnStart() {},
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    resolveAgentRuntimeLaunch: async () => ({ projectPath: dataDir, sidecarParams: { sessionId: "session",
      provider: { modelConfig: { input: ["text"] } }, audioEnhancement: { provider: { id: "aux" }, contextTurns: 2, prompt: "听" } } }),
    acquireSessionOperation: async () => () => {}, finishTurn: async (_, status) => calls.push([status]),
    emitAgentEvent: ({ event }) => { if (event.type === "status") statuses.push(event.status); },
    optionalWorkspaceRoot: async () => dataDir, setNotificationViewingSessionId() {},
  });
  return { calls, statuses, prompt: () => handlers.get(IPC.invoke.agentPrompt)(request),
    steer: () => handlers.get(IPC.invoke.agentSteer)({ ...request, expectedTurnId: "turn" }) };
}

for (const action of ["prompt", "steer"]) test(`${action}：先理解再投递，原音频与描述属于同一附件`, async t => {
  const f = await fixture(t);
  await f[action]();
  assert.deepEqual(f.calls.map(([name]) => name), action === "prompt"
    ? ["agent.prepareAudio", "session.appendMessage", "agent.prompt"] : ["agent.prepareAudio", "agent.steer"]);
  const prepare = f.calls[0][1], send = f.calls.at(-1)[1];
  assert.equal(prepare.text, "听");
  const message = f.calls[1][1].message;
  assert.equal(message.attachments.length, 1);
  assert.equal(message.attachments[0].ref, prepare.clips[0].mediaRef.ref);
  assert.deepEqual(message.attachments[0].audioUnderstanding, summary);
  assert.deepEqual(send.attachments[0].audioUnderstanding, summary);
  assert.equal(send.attachments[0].mediaRef, undefined);
  assert.equal(send.content, message.content);
});

test("增强失败不落库不发主模型，结束理解状态", async t => {
  const f = await fixture(t, true);
  await assert.rejects(f.prompt(), /音频理解失败/);
  assert.deepEqual(f.calls.map(([name]) => name), ["agent.prepareAudio", "error"]);
  assert.deepEqual(f.statuses.map(s => s.isRunning), [true, false]);
});
