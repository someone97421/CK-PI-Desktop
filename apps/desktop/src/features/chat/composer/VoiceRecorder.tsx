import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { IconArrowUp, IconClose, IconMic, IconPlay, IconStop } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { playNotificationChime } from "../../../lib/notification-sound";
import { useAppStore } from "../../../stores/app-store";
import { ImageViewer } from "../transcript/ImageViewer";
import { captureVoice, voicePointingEnabled, waveBars, type VoiceWave } from "./voice-capture";
import { capturePointing } from "./voice-pointing";
import { globalVoiceShortcutEnabled, voiceBinding, voiceShortcutCapturing, voiceShortcutEnabled } from "./voice-shortcut";
import { isVoiceModifier, matchesVoiceShortcut, voiceBindingFromEvent, voiceControl } from "../../../../electron/shared/voice-shortcut";
import "./voice-recorder.css";

type Props = {
  scope: string;
  modelKey: string;
  remote: boolean;
  enabled: boolean;
  uploadsRecording: boolean;
  supportsImages?: boolean;
  editor: RefObject<HTMLElement | null>;
  onConfirm: (file: File, action: "insert" | "send", images: File[]) => Promise<void>;
};

const holdMs = 320;
let nextRecordingId = 0;

type Trigger = "click" | "shortcut" | number;
type Recording = {
  trigger: Trigger;
  modelKey: string;
  capture: ReturnType<typeof captureVoice>;
  pointing?: ReturnType<typeof capturePointing>;
  id: number;
  pressedAt: number;
};
type PendingPreview = Pick<Recording, "capture" | "modelKey"> & { pages?: Promise<{ files: File[]; failed: boolean }> };
type Preview = VoiceWave & { file: File; modelKey: string; images: File[] | null; incomplete?: boolean };

function PointingPreview({ images, zh, disabled, remove }: { images: File[]; zh: boolean; disabled: boolean; remove: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [urls, setUrls] = useState<string[]>([]);
  const [index, setIndex] = useState<number | null>(null);
  useLayoutEffect(() => {
    const sources = images.map(image => URL.createObjectURL(image));
    setUrls(sources);
    return () => sources.forEach(url => URL.revokeObjectURL(url));
  }, [images]);
  const label = zh ? "指哪说哪" : "Point & Speak";
  const size = Math.ceil(images.reduce((sum, image) => sum + image.size, 0) / 1024);
  return <div className="voice-pointing">
    <TooltipButton ref={button} type="button" className="voice-insert" disabled={disabled}
      tooltip={zh ? "查看随语音发送的画面" : "Review images attached to this recording"} onClick={() => setIndex(0)}>
      {label} · {images.length} {zh ? "张" : "img"} · {size} KB
    </TooltipButton>
    <TooltipButton type="button" className="icon-btn" disabled={disabled} onClick={remove}
      tooltip={zh ? "移除全部画面，仅保留语音" : "Remove images and keep audio"}><IconClose size={14} /></TooltipButton>
    {index !== null && <ImageViewer focusReturnRef={button} selectedIndex={index} onSelect={setIndex} onClose={() => setIndex(null)}
      showThumbnails items={urls.map((url, i) => ({ kind: "preview", key: url, url, label: `${label} · ${i + 1}`, thumbnailText: String(i + 1) }))} />}
  </div>;
}

export function VoiceRecorder(props: Props) {
  return <ScopedRecorder key={props.scope} {...props} />;
}

function ScopedRecorder({ remote: web, enabled, modelKey, uploadsRecording, supportsImages, editor, onConfirm }: Props) {
  const { t, i18n } = useTranslation();
  const zh = (i18n.resolvedLanguage ?? i18n.language).startsWith("zh");
  const recording = useRef<Recording | null>(null);
  const [bridge, setBridge] = useState(window.piDesktop?.voicePointing);
  const remote = web && bridge === undefined;
  const composing = useRef(false);
  const [live, setLive] = useState<VoiceWave | null>(null);
  const [clip, setClip] = useState<Preview | null>(null);
  const [unfinished, setUnfinished] = useState<PendingPreview | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const file = clip?.file;
  const preparing = clip?.images === null;
  const [pointingFailed, setPointingFailed] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"insert" | "send" | null>(null);
  const sending = pending !== null;
  const audio = useRef<HTMLAudioElement>(null);
  const mic = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const confirmFromKeyboard = useEffectEvent((insert: boolean) => void confirm(insert ? "insert" : "send"));

  useLayoutEffect(() => {
    const player = audio.current;
    if (!file || !player) return;
    // 鼠标停止录音后按钮会卸载，只在焦点落空时接管快捷键。
    if (document.activeElement === document.body) panelRef.current?.focus({ preventScroll: true });
    const url = URL.createObjectURL(file);
    player.src = url;
    return () => {
      player.pause();
      player.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const discard = useCallback(() => {
    recording.current?.capture.close();
    recording.current?.pointing?.close();
    recording.current = null;
    setLive(null);
    setClip(null);
    setUnfinished(null);
    setPlaying(false);
    setPosition(0);
    setError("");
  }, []);

  const preparePreview = useCallback((current: PendingPreview) => {
    try {
      const result = current.capture.finish();
      setUnfinished(null);
      if (result) {
        setClip({ ...result, modelKey: current.modelKey, images: current.pages ? null : [] });
        if (current.pages) {
          void current.pages.then(({ files, failed }) => setClip(prev =>
            prev?.file === result.file ? { ...prev, images: files, incomplete: failed } : prev));
        }
        setError("");
      } else if (result === null) {
        setError(current.modelKey !== modelKey ? (zh ? "模型已切换，录音尚未开始" : "Model changed before audio was captured.")
          : (zh ? "未录到声音，请在授权后重新录音" : "No audio captured. Allow microphone access and try again."));
      }
    } catch {
      // 麦克风已关闭，保留采集缓冲以便重试封装，不重新录音。
      setUnfinished(current);
      setError(zh ? "无法生成录音预览，可重试" : "Could not prepare the recording. Try again.");
    }
  }, [modelKey, zh]);

  const finish = useCallback(() => {
    const current = recording.current;
    if (!current) return;
    recording.current = null;
    setLive(null);
    const { capture, modelKey, pointing } = current;
    if (!capture.hasAudio) pointing?.close();
    const pages = capture.hasAudio ? pointing?.finish().catch(() => ({ files: [], failed: true })) : undefined;
    preparePreview({ capture, modelKey, pages });
    if (capture.hasAudio && !remote) playNotificationChime(useAppStore.getState().settings?.notificationSounds, "recordingStopped");
  }, [preparePreview, remote]);

  const release = useCallback((trigger: "shortcut" | number) => {
    const current = recording.current;
    if (current?.trigger !== trigger) return;
    if (performance.now() - current.pressedAt >= holdMs) finish();
    else current.trigger = "click";
  }, [finish]);

  useLayoutEffect(() => {
    if (!web) return;
    const sync = () => {
      const next = window.piDesktop?.voicePointing;
      if (next === bridge) return;
      finish();
      setBridge(next);
    };
    window.addEventListener("pi-desktop:voice-settings", sync);
    return () => window.removeEventListener("pi-desktop:voice-settings", sync);
  }, [web, bridge, finish]);

  const start = useCallback((trigger: Trigger) => {
    if (bridge === null || !enabled || recording.current || file || unfinished) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
      setError(zh ? "无法录音，请使用支持麦克风的浏览器和 HTTPS" : "Recording requires microphone support and a secure connection (HTTPS).");
      return;
    }
    const fail = (reason: unknown) => {
      if (recording.current?.capture.hasAudio) {
        finish();
        setError(message => message || (zh ? "录音中断，已保留录到的部分" : "Recording interrupted. Partial audio kept."));
        return;
      }
      recording.current?.pointing?.close();
      recording.current = null;
      setLive(null);
      if (reason instanceof Error && reason.message === "recorder-busy") {
        setError(zh ? "另一个窗口正在录音，请先结束那段录音" : "Stop the recording in the other window first.");
        return;
      }
      setError(reason instanceof DOMException && reason.name === "NotAllowedError"
        ? (zh ? "请允许访问麦克风后重试" : "Allow microphone access and try again.")
        : reason instanceof DOMException && ["OverconstrainedError", "NotFoundError"].includes(reason.name)
          ? (zh ? "麦克风不可用，请在设置 → 语音中重新选择" : "Microphone unavailable. Choose another in Settings → Voice.")
          : (zh ? "录音失败，请检查麦克风后重试" : "Recording failed. Check your microphone and try again."));
    };
    setError("");
    try {
      const pressedAt = performance.now();
      setPointingFailed(false);
      const id = ++nextRecordingId;
      const claim = { id, held: trigger === "shortcut", shortcut: bridge?.settings?.shortcut ??
        (voiceShortcutEnabled() && (!bridge?.onGlobalCommand || !globalVoiceShortcutEnabled())) };
      const pointing = bridge && (bridge.settings?.pointing ?? voicePointingEnabled())
        ? capturePointing(bridge, () => setPointingFailed(true)) : undefined;
      setTimedOut(false);
      const capture = captureVoice(0, setLive, fail, "record", pointing?.tick, () => {
        setTimedOut(true);
        finish();
      }, bridge ? { bridge, claim } : undefined);
      recording.current = { trigger, capture, modelKey, pointing, id, pressedAt };
    } catch (reason) {
      fail(reason);
    }
  }, [bridge, enabled, file, finish, modelKey, unfinished, zh]);

  useLayoutEffect(() => () => {
    recording.current?.capture.close();
    recording.current?.pointing?.close();
    recording.current = null;
    bridge?.setRecorderStatus({ state: "unavailable" });
  }, [bridge]);
  const state = live ? "recording" : clip || unfinished ? "preview" : enabled ? "idle" : "unavailable";
  useLayoutEffect(() => {
    if (state !== "recording") bridge?.setRecorderStatus({ state });
  }, [bridge, state]);
  useLayoutEffect(() => {
    if (recording.current && (!enabled || modelKey !== recording.current.modelKey)) finish();
  }, [enabled, modelKey, finish]);

  useLayoutEffect(() => {
    const input = editor.current;
    // 组合键只取消尚未采到音频的长按，不能抹掉已录内容。
    const interruptShortcut = () => {
      if (recording.current?.capture.hasAudio) finish();
      else discard();
    };
    const unsubscribe = bridge?.onRecorderCommand(command => {
      if (command.action === "start") return start("click");
      if (recording.current?.id !== command.id) return;
      if (command.action === "release" && command.first) release("shortcut");
      else finish();
    });
    const compositionStart = () => {
      composing.current = true;
      if (recording.current?.trigger === "shortcut") interruptShortcut();
    };
    const compositionEnd = () => { composing.current = false; };
    const inputChanged = (event: Event) => {
      if (event instanceof InputEvent && !event.isComposing) compositionEnd();
    };
    const binding = () => bridge?.settings?.binding ?? voiceBinding();
    const allowed = () => !voiceShortcutCapturing() && (bridge?.settings?.shortcut ?? voiceShortcutEnabled());
    const toggle = () => {
      if (recording.current?.trigger === "click") finish();
      else if (!recording.current) start("shortcut");
    };
    // 全局监听由主窗口统一分流；聚焦输入框时保留原来的内联录音和草稿发送体验。
    const hotkey = (event: Event) => {
      if (event.defaultPrevented || !allowed()) return;
      const { action, background } = (event as CustomEvent).detail;
      if (action === "up") {
        if (recording.current?.trigger === "shortcut") release("shortcut");
        return;
      }
      if (!recording.current && (background || !input || document.activeElement !== input || !enabled)) return;
      event.preventDefault();
      if (composing.current) return;
      if (!file) toggle();
      else if (voiceControl(binding()) === "send") confirmFromKeyboard(false);
      else if (voiceControl(binding()) === "cancel") discard();
    };
    const press = (event: KeyboardEvent | MouseEvent) => {
      if (event.defaultPrevented || !enabled || file || !allowed() || !matchesVoiceShortcut(event, binding())) return;
      if (!recording.current && (!input || document.activeElement !== input)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!("repeat" in event && event.repeat)) toggle();
    };
    const down = (event: KeyboardEvent) => {
      if (voiceShortcutCapturing() || event.defaultPrevented) return;
      if (composing.current || event.isComposing || event.keyCode === 229) return;
      if (file && event.key === "Enter" && !event.ctrlKey && !event.metaKey && (!event.altKey || event.repeat) && !event.defaultPrevented &&
          (event.target === input || event.target === panelRef.current)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) confirmFromKeyboard(event.shiftKey);
        return;
      }
      if (event.key === "Escape" && (recording.current || unfinished) && !matchesVoiceShortcut(event, binding())) {
        event.preventDefault();
        event.stopPropagation();
        discard();
        return;
      }
      if (recording.current?.trigger === "shortcut" && event.code !== binding().code) {
        if (isVoiceModifier(event.key, binding())) return;
        if (event.key === "Enter" && recording.current.capture.hasAudio) {
          event.preventDefault();
          event.stopPropagation();
        }
        interruptShortcut();
        return;
      }
      press(event);
    };
    const up = (event: KeyboardEvent | MouseEvent) => {
      if (recording.current?.trigger !== "shortcut") return;
      const key = binding();
      if (voiceBindingFromEvent(event)?.code === key.code || ("key" in event && isVoiceModifier(event.key, key))) {
        event.preventDefault();
        release("shortcut");
      }
    };
    const suppressButton = (event: MouseEvent) => {
      if (allowed() && matchesVoiceShortcut(event, binding()) && (recording.current || document.activeElement === input)) event.preventDefault();
    };
    const windowBlur = () => {
      composing.current = false;
      if (remote || (recording.current?.trigger === "shortcut" && binding().code !== "AltRight" && !globalVoiceShortcutEnabled())) finish();
    };
    const visibility = () => { if (document.hidden) finish(); };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("mousedown", press, true);
    window.addEventListener("mouseup", up, true);
    window.addEventListener("contextmenu", suppressButton, true);
    window.addEventListener("auxclick", suppressButton, true);
    window.addEventListener("pi-desktop:voice-hotkey", hotkey);
    input?.addEventListener("blur", compositionEnd);
    input?.addEventListener("compositionstart", compositionStart);
    input?.addEventListener("compositionend", compositionEnd);
    input?.addEventListener("input", inputChanged);
    window.addEventListener("blur", windowBlur);
    window.addEventListener("pagehide", finish);
    if (remote) document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("mousedown", press, true);
      window.removeEventListener("mouseup", up, true);
      window.removeEventListener("contextmenu", suppressButton, true);
      window.removeEventListener("auxclick", suppressButton, true);
      window.removeEventListener("pi-desktop:voice-hotkey", hotkey);
      unsubscribe?.();
      input?.removeEventListener("blur", compositionEnd);
      input?.removeEventListener("compositionstart", compositionStart);
      input?.removeEventListener("compositionend", compositionEnd);
      input?.removeEventListener("input", inputChanged);
      window.removeEventListener("blur", windowBlur);
      window.removeEventListener("pagehide", finish);
      if (remote) document.removeEventListener("visibilitychange", visibility);
    };
  }, [bridge, discard, editor, enabled, file, finish, release, remote, start, unfinished]);

  async function confirm(action: "insert" | "send") {
    if (!file || !clip?.images || !enabled || sending) return;
    setPending(action);
    setError("");
    audio.current?.pause();
    try {
      await onConfirm(file, action, clip.images);
      discard();
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : (zh ? "操作失败，请重试" : "Please try again."));
    } finally {
      setPending(null);
    }
  }

  const stop = zh ? "停止录音并预览" : "Stop and preview";
  const label = live ? stop : remote ? (zh ? "点按开始，再点结束；长按录音，松开结束" : "Tap to start and stop, or hold to record and release to stop")
    : (zh ? "录制语音" : "Record a voice message");
  const wave = live ?? clip;
  const seconds = clip ? Math.ceil(clip.seconds) : Math.floor(live?.seconds ?? 0);
  const changed = clip && clip.modelKey !== modelKey;
  const uploadHint = clip && uploadsRecording ? t("chat.recordingUpload") : "";
  const hint = pending === "send" ? (zh ? "正在发送…" : "Sending…")
    : sending ? "" : changed && !enabled
    ? (zh ? "已切换模型，当前无法发送语音，录音已保留" : "Model changed. Voice sending is unavailable. Recording kept.")
    : clip && !enabled ? (zh ? "当前模型或会话暂不可发送语音，录音已保留" : "Voice sending unavailable for this model or chat. Recording kept.")
    : changed ? [zh ? "模型已切换，请确认后再发送录音" : "Model changed. Review the recording before sending.", uploadHint].join(" ").trim()
    : live && !live.seconds ? (zh ? "等待麦克风…" : "Waiting for microphone…")
    : uploadHint;
  const panel = (wave || error) && (
    <div className="voice-panel" ref={panelRef} tabIndex={-1}
      onMouseDown={event => { if (file || document.activeElement === editor.current) event.preventDefault(); }}>
      {wave && <div className="voice-record-bar" data-live={!!live}>
        {live ? (
          <TooltipButton type="button" className="icon-btn" tooltip={stop} onClick={finish} disabled={!live.seconds}>
            <IconStop size={16} />
          </TooltipButton>
        ) : (
          <>
            <audio ref={audio} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
              onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
              onEnded={() => setPosition(0)}
              onError={() => setError(zh ? "无法播放录音" : "Unable to play recording.")} />
            <TooltipButton type="button" className="icon-btn" disabled={sending}
              tooltip={playing ? (zh ? "暂停" : "Pause") : (zh ? "试听录音" : "Play recording")}
              onClick={() => {
                const player = audio.current;
                if (!player) return;
                if (!player.paused) player.pause();
                else void player.play().catch((reason) => {
                  if (player === audio.current && reason.name !== "AbortError") setError(zh ? "无法播放录音" : "Unable to play recording.");
                });
              }}>
              {playing ? <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3 2h4v12H3zm6 0h4v12H9z" /></svg> : <IconPlay size={16} />}
            </TooltipButton>
          </>
        )}
        <svg className="voice-wave" viewBox={`0 0 ${waveBars * 4} 32`} preserveAspectRatio="none" aria-hidden="true">
          {wave.peaks.map((value, index) => {
            const h = Math.min(32, 2 + 30 * Math.sqrt(value));
            const played = clip && index * clip.seconds < position * waveBars;
            return <rect key={index} x={(waveBars - wave.peaks.length + index) * 4} y={(32 - h) / 2}
              width="2.5" height={h} rx="1.25" opacity={live || played ? 1 : 0.5} />;
          })}
        </svg>
        <span className="voice-time">{String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}</span>
        {file && <TooltipButton type="button" className="voice-insert" disabled={!enabled || sending || preparing}
          tooltip={zh ? "插入语音（Shift+Enter）" : "Insert recording (Shift+Enter)"} onClick={() => void confirm("insert")}>
          {pending === "insert" ? "…" : zh ? "插入" : "Insert"}
        </TooltipButton>}
        {file && <TooltipButton type="button" className="send-btn" disabled={!enabled || sending || preparing} onClick={() => void confirm("send")}
          tooltip={pending === "send" ? (zh ? "正在发送" : "Sending") : (zh ? "插入语音并发送（Enter）" : "Insert recording and send (Enter)")}>
          {pending === "send" ? "…" : <IconArrowUp size={16} />}
        </TooltipButton>}
        <TooltipButton type="button" className="icon-btn" disabled={sending} onClick={discard} tooltip={zh ? "取消录音" : "Discard recording"}>
          <IconClose size={16} />
        </TooltipButton>
      </div>}
      {live && live.seconds > 0 && recording.current?.pointing && !pointingFailed && <span role="status">
        {recording.current.pointing.started
          ? (zh ? "指哪说哪 · 正在采集屏幕和鼠标轨迹" : "Point & Speak · Capturing screen and pointer")
          : (zh ? "指哪说哪 · 移动鼠标开始采集画面" : "Point & Speak · Move the pointer to start screen capture")}
      </span>}
      {supportsImages === false && !!clip?.images?.length && <span role="status">
        {zh ? "当前模型未启用图片输入，可能看不到指引。" : "Image input is off. The model may not see the pointer images."}
      </span>}
      {clip && timedOut && <span role="status">{zh ? "已达录音时长上限，已自动停止。" : "Recording stopped at the time limit."}</span>}
      {preparing && <span role="status">{zh ? "正在合成指引画面…" : "Preparing pointer images…"}</span>}
      {clip?.images && clip.images.length > 0 && <PointingPreview images={clip.images} zh={zh} disabled={sending}
        remove={() => setClip({ ...clip, images: [], incomplete: false })} />}
      {((live && pointingFailed) || clip?.incomplete) && <span role="status">
        {zh ? "画面采集不完整，语音不受影响。请检查屏幕录制权限。" : "Incomplete screen capture. Audio is unaffected. Check screen recording access."}
      </span>}
      {hint && <span role="status">{hint}</span>}
      {error && <div className="voice-record-error" role="alert">
        {error}
        {unfinished && <button type="button" className="voice-insert" onClick={() => preparePreview(unfinished)}>
          {zh ? "重试" : "Retry"}
        </button>}
        {!wave && <TooltipButton type="button" className="icon-btn" onClick={discard}
          tooltip={unfinished ? (zh ? "取消录音" : "Discard recording") : (zh ? "关闭" : "Close")}>
          <IconClose size={16} />
        </TooltipButton>}
      </div>}
    </div>
  );
  const shell = panel && (editor.current ?? mic.current)?.closest(".composer-shell");
  return (
    <>
      {enabled && !file && !unfinished && (
        <TooltipButton type="button" ref={mic} className="icon-btn icon-btn-square voice-mic"
          tooltip={label} aria-pressed={!!live} disabled={bridge === null}
          onMouseDown={event => { if (document.activeElement === editor.current) event.preventDefault(); }}
          onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => {
            if (!remote || !event.isPrimary || event.button !== 0) return;
            if (recording.current?.trigger === "click") return finish();
            if (recording.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            event.preventDefault();
            start(event.pointerId);
          }}
          onPointerUp={(event) => release(event.pointerId)}
          onLostPointerCapture={(event) => {
            if (event.pointerId === recording.current?.trigger) discard();
          }}
          onPointerCancel={(event) => {
            if (event.pointerId === recording.current?.trigger) discard();
          }}
          onClick={(event) => {
            if (remote && (event.detail !== 0 || ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType))) return;
            if (recording.current) finish();
            else start("click");
          }}
        >
          {live ? <IconStop size={15} /> : <IconMic size={15} />}
        </TooltipButton>
      )}
      {shell ? createPortal(panel, shell) : panel}
    </>
  );
}
