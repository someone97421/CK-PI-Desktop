import { encodePcm16, StreamingPcmResampler } from "@pi-desktop/voice-runtime/live";
import workletUrl from "../../voice/live/pcm-worklet.js?url&no-inline";
import type { PointingBridge, RecordingClaim } from "../../../../electron/shared/voice-pointing";
import { globalVoiceShortcutEnabled, voiceBinding, voiceShortcutCapturing, voiceShortcutEnabled } from "./voice-shortcut";

const rate = 16_000;
export const waveBars = 36;
export type VoiceWave = { seconds: number; peaks: number[] };

const deviceKey = "pi.desktop.voiceInputDevice";
const pointingKey = "pi.desktop.voicePointing";
const timeoutKey = "pi.desktop.voiceRecordingTimeoutSeconds";
export const defaultRecordingTimeout = 300;

let publishing = false;
export function publishRecorderSettings() {
  if (publishing) return;
  publishing = true;
  try {
    window.piDesktop?.voicePointing?.publishSettings?.({
      pointing: voicePointingEnabled(), timeout: recordingTimeoutSeconds(),
      shortcut: !voiceShortcutCapturing() && voiceShortcutEnabled(),
      binding: voiceBinding(), global: globalVoiceShortcutEnabled(),
    });
    window.dispatchEvent(new Event("pi-desktop:voice-settings"));
  } finally {
    publishing = false;
  }
}

export function recordingTimeoutSeconds() {
  try {
    const seconds = Number(localStorage.getItem(timeoutKey));
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : defaultRecordingTimeout;
  } catch {
    return defaultRecordingTimeout;
  }
}

export function setRecordingTimeout(seconds: number) {
  localStorage.setItem(timeoutKey, String(seconds));
}

export function voicePointingEnabled() {
  try {
    return localStorage.getItem(pointingKey) === "true";
  } catch {
    return false;
  }
}

export function setVoicePointing(enabled: boolean) {
  localStorage.setItem(pointingKey, String(enabled));
}

export function microphoneId() {
  try {
    return localStorage.getItem(deviceKey) ?? "";
  } catch {
    // 浏览器禁用站点存储时仍可使用默认输入设备。
    return "";
  }
}

export function selectMicrophone(id: string) {
  if (id) localStorage.setItem(deviceKey, id);
  else localStorage.removeItem(deviceKey);
}

function waveFile(chunks: Uint8Array[], bytes: number) {
  const wav = new Uint8Array(44 + bytes);
  const header = new DataView(wav.buffer);
  const text = new TextEncoder();
  wav.set(text.encode("RIFF"));
  header.setUint32(4, 36 + bytes, true);
  wav.set(text.encode("WAVEfmt "), 8);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  wav.set(text.encode("data"), 36);
  header.setUint32(40, bytes, true);
  let offset = 44;
  for (const chunk of chunks) {
    wav.set(chunk, offset);
    offset += chunk.length;
  }
  const durationMs = Math.round(bytes * 500 / rate);
  return new File([wav], `pi-voice-${durationMs}.wav`, { type: "audio/wav" });
}

/** 每次按下独占一组资源；授权弹窗未关闭时也可以同步取消。 */
export function captureVoice(
  holdMs: number,
  progress: (wave: VoiceWave) => void,
  fail: (error: unknown) => void,
  mode: "record" | "meter" = "record",
  onAudioFrame?: (elapsedMs: number) => void,
  onTimeout?: () => void,
  lease?: { bridge: PointingBridge; claim: RecordingClaim },
) {
  const context = new AudioContext();
  const chunks: Uint8Array[] = [];
  const peaks: number[] = [];
  let delay: number | undefined;
  let timeout: number | undefined;
  let started = false;
  let bytes = 0;
  let closed = false;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;

  function close() {
    if (closed) return;
    closed = true;
    window.clearTimeout(delay);
    window.clearTimeout(timeout);
    stream?.getTracks().forEach((track) => track.stop());
    source?.disconnect();
    node?.disconnect();
    node?.port.close();
    lease?.bridge.releaseRecorder(lease.claim.id);
    void context.close();
  }

  function interrupt(error: unknown) {
    if (closed) return;
    close();
    fail(error);
  }

  function expire() {
    if (closed) return;
    close();
    onTimeout?.();
  }

  async function start() {
    started = true;
    progress({ seconds: 0, peaks: [] });
    if (lease) {
      const acquired = await lease.bridge.claimRecorder(lease.claim);
      if (closed) return;
      if (!acquired) throw new Error("recorder-busy");
    }
    const id = microphoneId();
    const audio = { channelCount: 1, ...(id && { deviceId: { exact: id } }) };
    await Promise.all([
      navigator.mediaDevices.getUserMedia({ audio }).then((input) => {
        if (closed) {
          input.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = input;
        input.getAudioTracks()[0].onended = interrupt;
      }),
      context.audioWorklet.addModule(workletUrl),
    ]);
    if (closed || !stream) return;
    if (context.state !== "running") await context.resume();
    if (closed) return;
    const resampler = new StreamingPcmResampler(context.sampleRate, rate);
    source = context.createMediaStreamSource(stream);
    node = new AudioWorkletNode(context, "pi-live-pcm", {
      channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
    });
    node.onprocessorerror = interrupt;
    let frames = 0;
    let level = 0;
    const limitMs = mode === "record" && onTimeout ? (lease?.bridge.settings?.timeout ?? recordingTimeoutSeconds()) * 1000 : undefined;
    node.port.onmessage = ({ data }) => {
      if (closed || data.kind !== "input-frame") return;
      if (mode === "meter") {
        for (const sample of new Float32Array(data.samples)) level = Math.max(level, Math.abs(sample));
        if (++frames % 4 === 0) {
          progress({ seconds: 0, peaks: [level] });
          level = 0;
        }
        return;
      }
      const samples = resampler.push(new Float32Array(data.samples));
      if (!samples.length) return;
      const chunk = encodePcm16(samples);
      chunks.push(chunk);
      bytes += chunk.length;
      const elapsedMs = Math.round(bytes * 500 / rate);
      onAudioFrame?.(elapsedMs);
      const index = Math.floor((chunks.length - 1) / 4);
      let peak = peaks[index] ?? 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      peaks[index] = peak;
      // 后台定时器可能延迟，音频达到上限时也立即停止。
      if (limitMs !== undefined && elapsedMs >= limitMs) return expire();
      if (chunks.length === 1 || chunks.length % 4 === 0) {
        progress({ seconds: bytes / (2 * rate), peaks: peaks.slice(-waveBars) });
      }
    };
    node.port.postMessage({ kind: "set-gate", captureEpoch: 1, muted: false });
    source.connect(node);
    node.connect(context.destination);
    // 录音接通才开始倒计时；无后续音频帧时也要释放麦克风。
    if (limitMs !== undefined && limitMs <= 0x7fffffff) timeout = window.setTimeout(expire, limitMs);
  }

  // iOS 在原始手势中唤醒音频上下文，确认长按后才申请麦克风。
  void context.resume().catch(interrupt);
  if (holdMs) delay = window.setTimeout(() => void start().catch(interrupt), holdMs);
  else void start().catch(interrupt);
  return {
    close,
    get hasAudio() { return bytes > 0; },
    finish() {
      close();
      if (!started) return undefined;
      if (!bytes) return null;
      const overview = Array<number>(waveBars).fill(0);
      for (let i = 0; i < waveBars; i++) {
        const end = Math.ceil((i + 1) * peaks.length / waveBars);
        for (let j = Math.floor(i * peaks.length / waveBars); j < end; j++) {
          overview[i] = Math.max(overview[i], peaks[j]);
        }
      }
      return { file: waveFile(chunks, bytes), seconds: bytes / (2 * rate), peaks: overview };
    },
  };
}
