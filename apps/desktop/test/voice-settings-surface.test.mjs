import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

import { enhancementModels, recordingTarget } from "../src/features/chat/composer/voice-model.ts";

const model = { id: "audio", supportsAudio: true, maxInlineAudioMB: 8 };
const provider = { id: "a", name: "Demo", enabled: true, hasSecret: true, models: [model], audioInputModelIds: [model.id] };
const enhancement = { enabled: true, providerId: provider.id, modelId: model.id, contextTurns: 0, prompt: "Demo" };

test("原声优先，增强仅允许已启用、凭据就绪且协议和模型均支持音频的配置", () => {
  const other = { ...provider, id: "main", models: [{ ...model, maxInlineAudioMB: 2 }] };
  const providers = [provider, other];
  assert.equal(recordingTarget(other, other.models[0], providers, enhancement).model.maxInlineAudioMB, 2);
  assert.equal(recordingTarget(other, undefined, providers, enhancement).model.maxInlineAudioMB, 8);
  assert.equal(recordingTarget(other, undefined, providers, { ...enhancement, enabled: false }), undefined);
  for (const patch of [{ enabled: false }, { hasSecret: false }, { audioInputModelIds: [] },
    { models: [{ ...model, supportsAudio: false }] }, { models: [] }]) {
    const invalid = [{ ...provider, ...patch }];
    assert.deepEqual(enhancementModels(invalid, "audio"), []);
    assert.equal(recordingTarget(other, undefined, invalid, enhancement), undefined);
  }
  assert.equal(enhancementModels([{ ...provider, hasSecret: false, authKind: "none" }], "audio").length, 1);
});

test("按实际录音接收模型的音频传输设置提示上传", () => {
  const urlModel = { ...model, audioTransport: "url" };
  const responses = { ...provider, apiStyle: "responses", models: [urlModel] };
  assert.equal(recordingTarget(undefined, undefined, [responses], enhancement).uploadsRecording, true);
  const shared = { ...model, videoTransport: "url" };
  assert.equal(recordingTarget(responses, shared, [], enhancement).uploadsRecording, false);
  assert.equal(recordingTarget({ ...provider, apiStyle: "google_generative_ai" }, shared, [], enhancement).uploadsRecording, true);
});

const video = { id: "video", supportsVideo: true };
const both = { ...provider, models: [model, video], videoInputModelIds: [video.id] };

test("音视频能力与协议分别筛选，录音不使用视频辅助模型", () => {
  assert.deepEqual(enhancementModels([both], "video").map(item => item.model), [video]);
  assert.deepEqual(enhancementModels([both], "audio").map(item => item.model), [model]);
  assert.deepEqual(enhancementModels([{ ...both, videoInputModelIds: [model.id] }], "video"), []);
  assert.equal(recordingTarget(both, video, [both], { ...enhancement, modelId: video.id }), undefined);
});

test("多模态设置渲染、录音设备约束与释放", async (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost" },
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      piDesktop: {
        voicePointing: { frame: assert.fail, cursor: assert.fail },
        on: () => () => undefined,
        invoke: async () => ({ ok: true, data: { voice: { enabled: true } } }),
      },
    },
  });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else delete globalThis.window;
  });

  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    resolve: { alias: [{ find: /^@pi-desktop\/shared$/, replacement: fileURLToPath(new URL("../../../packages/shared/src/index.ts", import.meta.url)) }] },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());

  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { initReactI18next } = await import("react-i18next");
  const { createInstance } = await import("i18next");
  await createInstance().use(initReactI18next).init({ lng: "cimode", resources: {} });
  const { VoiceSettingsSection } = await server.ssrLoadModule(
    "/src/features/settings/voice/VoiceSettingsSection.tsx",
  );
  let savedPatch;
  const html = renderToStaticMarkup(
    React.createElement(VoiceSettingsSection, {
      providers: [],
      settings: {
        voice: {
          enabled: true,
          deviceId: "legacy-microphone",
          languages: ["zh"],
          chineseVariant: "simplified",
          modelId: "legacy-transcription-model",
        },
        liveVoice: { enabled: false, bindings: [] },
      },
      saveSettings: async (patch) => {
        savedPatch = patch;
      },
    }),
  );

  assert.match(html, /settings\.recording\.device/);
  assert.match(html, /settings\.recording\.shortcut/);
  assert.match(html, /settings\.recording\.shortcutHint/);
  assert.match(html, /settings\.recording\.timeout/);
  assert.match(html, /settings\.recording\.pointing/);
  assert.match(html, /settings\.recording\.enable" disabled/);
  assert.match(html, /settings\.recording\.turns"[^>]*value="2"/);
  assert.doesNotMatch(html, /liveVoice/);
  const enabled = renderToStaticMarkup(React.createElement(VoiceSettingsSection, {
    providers: [both], settings: {
      audioEnhancement: enhancement,
      videoEnhancement: { ...enhancement, modelId: video.id, contextTurns: 4, prompt: "Summarize video" },
    }, saveSettings: assert.fail,
  }));
  assert.match(enabled, /Demo · audio/);
  assert.match(enabled, /Demo · video/);
  assert.match(enabled, /settings\.recording\.videoPrompt"[^>]*>Summarize video/);
  assert.match(enabled, /settings\.recording\.turns"[^>]*value="4"/);
  assert.equal(enabled.match(/settings\.recording\.reset/g)?.length, 2);
  assert.match(enabled, /aria-checked="true" aria-label="settings\.recording\.enable"/);
  assert.match(enabled, /settings\.recording\.turns"[^>]*value="0"/);
  for (const legacyLabel of [
    "settings.voiceEnable",
    "settings.voiceMicrophone",
    "settings.voiceLanguages",
    "settings.voiceChineseVariant",
    "settings.voiceModel",
    "legacy-microphone",
    "legacy-transcription-model",
  ]) {
    assert.equal(html.includes(legacyLabel), false, `legacy UI leaked: ${legacyLabel}`);
  }
  assert.equal(savedPatch, undefined);

  assert.match(html, /settings\.recording\.timeout"[^>]*value="300"/);
  const { captureVoice, selectMicrophone, voicePointingEnabled, setVoicePointing, recordingTimeoutSeconds, setRecordingTimeout } =
    await server.ssrLoadModule("/src/features/chat/composer/voice-capture.ts");
  const storage = new Map();
  const mock = (target, key, value) => {
    const previous = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(target, key, previous) : delete target[key]);
  };
  mock(globalThis, "localStorage", { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) });
  assert.equal(voicePointingEnabled(), false);
  setVoicePointing(true);
  assert.equal(voicePointingEnabled(), true);
  let closed = 0, stopped = 0, request, resolveInput, port;
  mock(globalThis, "AudioContext", class {
    sampleRate = 16000;
    state = "running";
    audioWorklet = { addModule: async () => {} };
    async resume() {}
    close() { closed++; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  });
  mock(globalThis, "AudioWorkletNode", class {
    port = port = { postMessage() {}, close() {} };
    connect() {}
    disconnect() {}
  });
  mock(navigator, "mediaDevices", { getUserMedia: constraints => {
    request = constraints.audio;
    return new Promise(resolve => { resolveInput = resolve; });
  } });
  const stream = { getTracks: () => [{ stop() { stopped++; } }], getAudioTracks: () => [{}] };
  selectMicrophone("usb");
  let peak;
  const meter = captureVoice(0, wave => { peak = wave.peaks[0]; }, assert.fail, "meter", assert.fail);
  assert.deepEqual(request.deviceId, { exact: "usb" });
  resolveInput(stream);
  await new Promise(setImmediate);
  for (let i = 0; i < 4; i++) port.onmessage({ data: { kind: "input-frame", samples: [-0.5] } });
  assert.equal(peak, 0.5);
  meter.close();
  meter.close();
  assert.equal(stopped, 1);
  selectMicrophone("");
  const pending = captureVoice(0, () => {}, assert.fail);
  assert.equal(request.deviceId, undefined);
  pending.close();
  resolveInput(stream);
  await new Promise(setImmediate);
  assert.equal(stopped, 2);
  assert.equal(closed, 2);

  const ticks = [];
  const recording = captureVoice(0, () => {}, assert.fail, "record", ms => ticks.push(ms));
  resolveInput(stream);
  await new Promise(setImmediate);
  assert.equal(recording.hasAudio, false);
  assert.deepEqual(ticks, []);
  port.onmessage({ data: { kind: "input-frame", samples: new Float32Array(320).fill(0.5) } });
  assert.equal(recording.hasAudio, true);
  recording.close();
  const preview = recording.finish();
  assert.deepEqual(ticks, [Math.round(preview.seconds * 1000)]);
  assert.equal(preview.file.type, "audio/wav");
  assert.ok(preview.file.size > 44);
  assert.deepEqual(await recording.finish().file.bytes(), await preview.file.bytes());
  assert.equal(stopped, 3);
  assert.equal(closed, 3);

  let timer, expired = 0;
  mock(window, "setTimeout", (fn, ms) => (timer = { fn, ms }));
  mock(window, "clearTimeout", handle => { if (handle === timer) timer = undefined; });
  assert.equal(recordingTimeoutSeconds(), 300);
  const limited = captureVoice(0, () => {}, assert.fail, "record", undefined, () => expired++);
  assert.equal(timer, undefined);
  resolveInput(stream);
  await new Promise(setImmediate);
  assert.equal(timer.ms, 300000);
  port.onmessage({ data: { kind: "input-frame", samples: new Float32Array(320) } });
  timer.fn();
  assert.equal(expired, 1);
  assert.equal(timer, undefined);
  assert.equal(stopped, 4);
  assert.ok(limited.finish().file.size > 44);

  setRecordingTimeout(1);
  const short = captureVoice(0, () => {}, assert.fail, "record", undefined, () => expired++);
  resolveInput(stream);
  await new Promise(setImmediate);
  assert.equal(timer.ms, 1000);
  for (let i = 0; i < 55; i++) port.onmessage({ data: { kind: "input-frame", samples: new Float32Array(320) } });
  assert.equal(expired, 2);
  assert.equal(timer, undefined);
  assert.equal(stopped, 5);
  assert.ok(Math.abs(short.finish().seconds - 1) < 0.021);

  const releases = [];
  const lease = { claim: { id: 12, held: false, shortcut: true }, bridge: {
    claimRecorder: async () => false, releaseRecorder: id => releases.push(id), settings: { timeout: 8 },
  } };
  let failure;
  request = undefined;
  captureVoice(0, () => {}, error => { failure = error; }, "record", undefined, assert.fail, lease);
  await new Promise(setImmediate);
  assert.equal(failure.message, "recorder-busy");
  assert.equal(request, undefined);
  lease.bridge.claimRecorder = async () => true;
  const canceled = captureVoice(0, () => {}, assert.fail, "record", undefined, assert.fail, lease);
  canceled.close();
  await new Promise(setImmediate);
  assert.equal(request, undefined);
  const sidebar = captureVoice(0, () => {}, assert.fail, "record", undefined, assert.fail, lease);
  await new Promise(setImmediate);
  resolveInput(stream);
  await new Promise(setImmediate);
  assert.equal(timer.ms, 8000);
  sidebar.close();
  assert.deepEqual(releases, [12, 12, 12]);
});

test("输入框挂载普通录音入口，不恢复实时语音", async () => {
  const composer = await readFile(
    new URL("../src/components/Composer.tsx", import.meta.url),
    "utf8",
  );
  const toolbar = await readFile(
    new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
    "utf8",
  );

  assert.match(composer, /<VoiceRecorder/);
  assert.match(composer, /target\?\.model.maxInlineAudioMB/);
  assert.doesNotMatch(composer, /VoiceOverlay|voiceEnabled/);
  assert.match(toolbar, /\{voiceRecorder\}/);
  assert.doesNotMatch(toolbar, /LiveVoiceControls/);
  assert.doesNotMatch(toolbar, /VoiceMicButton|voicePhase|onVoiceToggle|onVoiceCancel/);
});
