import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { builtinModeRuns } from "./helpers/builtin-mode-runs.mjs";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { IPC, formatPromptPathText, voiceDurationMs, voicePointingImages } = await import("@pi-desktop/shared");

const summary = { audioId: "audio_example", text: "先有人声，随后是独奏", providerId: "aux", modelId: "listen", promptHash: "hash", createdAt: "now" };
const videoSummary = { videoId: "video_example", text: "舞台演奏", providerId: "aux", modelId: "watch", promptHash: "hash", createdAt: "now" };
async function fixture(t, fail = false, supportsVision = false) {
  const dataDir = await mkdtemp(join(tmpdir(), "audio-ipc-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const path = join(dataDir, "pi-voice-5000.wav");
  await writeFile(path, "audio");
  const videoPath = join(dataDir, "clip.mp4");
  await writeFile(videoPath, "video");
  const handlers = new Map(), calls = [], statuses = [];
  const request = { sessionId: "session", content: `分析 ${formatPromptPathText(path)} ${formatPromptPathText(videoPath)}`,
    attachments: [
      { kind: "file", name: "pi-voice-5000.wav", path, mimeType: "audio/wav" },
      { kind: "file", name: "clip.mp4", path: videoPath, mimeType: "video/mp4" },
    ] };
  const host = { async call(method, params) {
    if (method === "settings.get") return {};
    if (method === "session.get") return { session: { id: "session", projectPath: dataDir, messages: [] } };
    if (method === "session.beginTurn") return { turnId: "turn" };
    if (method === "session.appendMessage") { calls.push([method, params]); return {}; }
    assert.fail(method);
  } };
  const sidecar = { setProjectInstructionRoot() {}, async call(method, params) {
    if (method === "agent.steeringContext") return { projectPath: dataDir, supportsVision, enhanceAudio: true, enhanceVideo: true };
    calls.push([method, params]);
    if (method === "agent.prepareMedia") {
      if (!params.expectedTurnId) {
        const current = await handlers.get(IPC.invoke.agentGetStatus)(request.sessionId);
        assert.equal(current.scratchBusy, true);
        assert.deepEqual(current.status, statuses.at(-1));
      }
      if (fail) throw new Error("音频理解失败");
      return [summary, videoSummary];
    }
    return { accepted: true, turnId: "turn" };
  } };
  registerAgentIpc({
    dataDir, modeRuns: builtinModeRuns, registrar: { handle: (id, handler) => handlers.set(id, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => null, isTurnDispatchable: () => true,
    logger: { app() {} }, activeTurns: new Map(), activeTurnUsages: new Map(), recordTurnStart() {},
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    resolveAgentRuntimeLaunch: async () => ({ projectPath: dataDir, sidecarParams: { sessionId: "session",
      provider: { modelConfig: { input: supportsVision ? ["text", "image"] : ["text"] } },
      audioEnhancement: { provider: { id: "aux" }, contextTurns: 2, prompt: "听" },
      videoEnhancement: { provider: { id: "aux" }, contextTurns: 1, prompt: "看" } } }),
    acquireSessionOperation: async () => () => {}, finishTurn: async (_, status) => calls.push([status]),
    emitAgentEvent: ({ event }) => { if (event.type === "status") statuses.push(event.status); },
    optionalWorkspaceRoot: async () => dataDir, setNotificationViewingSessionId() {},
  });
  return { calls, statuses, request, dataDir, prompt: () => handlers.get(IPC.invoke.agentPrompt)(request),
    steer: () => handlers.get(IPC.invoke.agentSteer)({ ...request, expectedTurnId: "turn" }) };
}

for (const action of ["prompt", "steer"]) test(`${action}：混合媒体按附件顺序一次理解再投递`, async t => {
  const f = await fixture(t);
  await f[action]();
  assert.deepEqual(f.calls.map(([name]) => name), action === "prompt"
    ? ["agent.prepareMedia", "session.appendMessage", "agent.prompt"] : ["agent.prepareMedia", "agent.steer"]);
  const prepare = f.calls[0][1], send = f.calls.at(-1)[1];
  assert.equal(prepare.text, "分析");
  assert.deepEqual(prepare.clips.map(clip => clip.name), ["pi-voice-5000.wav", "clip.mp4"]);
  if (action === "prompt") {
    assert.equal(f.statuses[0].activity.understandingMedia, "mixed");
    assert.equal(prepare.audioEnhancement.prompt, "听");
    assert.equal(prepare.videoEnhancement.prompt, "看");
  } else assert.equal(prepare.expectedTurnId, "turn");
  const message = f.calls[1][1].message;
  assert.equal(message.attachments.length, 2);
  assert.equal(message.attachments[1].ref, prepare.clips[1].mediaRef.ref);
  assert.deepEqual(message.attachments[1].videoUnderstanding, videoSummary);
  assert.deepEqual(send.attachments[1].videoUnderstanding, videoSummary);
  assert.equal(send.attachments[1].mediaRef, undefined);
  assert.equal(message.attachments[0].ref, prepare.clips[0].mediaRef.ref);
  assert.deepEqual(message.attachments[0].audioUnderstanding, summary);
  assert.deepEqual(send.attachments[0].audioUnderstanding, summary);
  assert.equal(send.attachments[0].mediaRef, undefined);
  assert.equal(send.content, message.content);
});

test("增强失败不落库不发主模型，结束理解状态", async t => {
  const f = await fixture(t, true);
  await assert.rejects(f.prompt(), /音频理解失败/);
  assert.deepEqual(f.calls.map(([name]) => name), ["agent.prepareMedia", "error"]);
  assert.deepEqual(f.statuses.map(s => s.isRunning), [true, false]);
});

for (const action of ["prompt", "steer"]) test(`${action}：增强和历史回听只关联同次录音的指引页，主模型按能力独立收图`, async t => {
  const vision = action === "prompt";
  const f = await fixture(t, false, vision);
  const group = "a".repeat(32);
  const voice = f.request.attachments[0];
  voice.name = `pi-voice-5000-${group}.wav`;
  assert.equal(voiceDurationMs(voice.name, voice.mimeType), 5000);
  for (const name of [`pi-point-2-3000ms-${group}.webp`, "ordinary.webp", `pi-point-1-0ms-${"b".repeat(32)}.webp`, `pi-point-1-50ms-${group}.webp`]) {
    const path = join(f.dataDir, name);
    await writeFile(path, name);
    f.request.content += ` ${formatPromptPathText(path)}`;
    f.request.attachments.push({ kind: "image", name, path, mimeType: "image/webp" });
  }
  await f[action]();
  const prepare = f.calls[0][1], send = f.calls.at(-1)[1];
  const stored = f.calls[1][1].message.attachments;
  const expected = [stored[5], stored[2]].map(({ ref, mimeType, size }) => ({ ref, mimeType, size }));
  assert.deepEqual(prepare.clips[0].pointingImages, expected);
  assert.equal(prepare.clips[1].pointingImages, undefined);
  assert.deepEqual(send.attachments[0].pointingImages, expected);
  assert.equal(send.attachments.filter(a => a.kind === "image").length, vision ? 4 : 0);
  assert.deepEqual(voicePointingImages(stored[0], stored), expected);
  assert.equal(voicePointingImages({ ...stored[0], name: "pi-voice-5000.wav" }, stored), undefined);
});
