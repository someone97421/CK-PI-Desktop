import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect, type MenuSelectOption } from "../../../components/settings/SettingsMenuSelect";
import { Button, Input, SettingsToggle } from "../../../components/ui";
import {
  captureVoice, defaultRecordingTimeout, microphoneId, recordingTimeoutSeconds, selectMicrophone,
  setRecordingTimeout, setVoicePointing, voicePointingEnabled,
} from "../../chat/composer/voice-capture";
import { rightAltRecordingEnabled, setRightAltRecording } from "../../chat/composer/voice-shortcut";
import { SettingsCard, SettingsRow } from "../primitives";

export function RecordingSettings() {
  const { t } = useTranslation();
  const [device, setDevice] = useState(microphoneId);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [listFailed, setListFailed] = useState(false);
  const [shortcut, setShortcut] = useState(rightAltRecordingEnabled);
  const [pointing, setPointing] = useState(voicePointingEnabled);
  const [timeoutSeconds, setTimeoutSeconds] = useState(recordingTimeoutSeconds);
  const [error, setError] = useState("");
  const capture = useRef<ReturnType<typeof captureVoice> | null>(null);
  const [level, setLevel] = useState<number | "waiting" | null>(null);
  const active = typeof level === "number";
  const stop = useCallback(() => {
    capture.current?.close();
    capture.current = null;
    setLevel(null);
  }, []);

  useEffect(() => {
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", stop);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", stop);
      capture.current?.close();
    };
  }, [stop]);

  // 授权后才能取得真实设备名称；打开设置本身不申请权限。
  useEffect(() => {
    const media = navigator.mediaDevices;
    let generation = 0;
    async function refresh() {
      const current = ++generation;
      try {
        const devices = await media.enumerateDevices();
        if (current !== generation) return;
        setInputs(devices.filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default"));
        setListFailed(false);
      } catch {
        if (current === generation) setListFailed(true);
      }
    }
    void refresh();
    media?.addEventListener("devicechange", refresh);
    return () => {
      generation++;
      media?.removeEventListener("devicechange", refresh);
    };
  }, [active]);

  function test() {
    setError("");
    setLevel("waiting");
    function fail(reason: unknown) {
      stop();
      setError(reason instanceof DOMException && reason.name === "NotAllowedError"
        ? "settings.recording.denied" : "settings.recording.failure");
    }
    try {
      capture.current = captureVoice(0, ({ peaks }) => {
        if (peaks.length) setLevel(Math.min(1, Math.sqrt(peaks[0])));
      }, fail, "meter");
    } catch (reason) { fail(reason); }
  }

  const options: MenuSelectOption[] = [
    { id: "", label: t("settings.recording.system") },
    ...inputs.map(({ deviceId, label }, index) => ({
      id: deviceId, label: label || t("settings.recording.unnamed", { number: index + 1 }),
    })),
  ];
  if (!options.some(option => option.id === device)) {
    options.push({ id: device, label: t("settings.recording.missing"), disabled: true });
  }

  return (
    <SettingsCard title={t("settings.recording.title")}>
      <SettingsRow title={t("settings.recording.device")} description={t("settings.recording.deviceHint")}
        detail={listFailed ? t("settings.recording.listFailed") : undefined}>
        <SettingsMenuSelect label={t("settings.recording.device")} value={device} options={options}
          onChange={id => {
            stop();
            try {
              selectMicrophone(id);
              setDevice(id);
              setError("");
            } catch { setError("settings.recording.saveFailed"); }
          }} />
      </SettingsRow>
      <SettingsRow title={t("settings.recording.level")} detail={level === "waiting"
        ? <span role="status">{t("settings.recording.waiting")}</span>
        : <meter aria-label={t("settings.recording.level")} value={level ?? 0} style={{ width: "100%" }} />}>
        <Button size="sm" onClick={level === null ? test : stop}>
          {t(level === null ? "settings.recording.test" : "settings.recording.stop")}
        </Button>
      </SettingsRow>
      <SettingsRow title={t("settings.recording.timeout")} description={t("settings.recording.timeoutHint", { seconds: defaultRecordingTimeout })}>
        <div className="settings-number-control">
          <Input type="number" min={1} step={1} inputMode="numeric" defaultValue={timeoutSeconds}
            aria-label={t("settings.recording.timeout")} placeholder={String(defaultRecordingTimeout)}
            onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
            onBlur={({ currentTarget: field }) => {
              const seconds = field.value === "" && !field.validity.badInput ? defaultRecordingTimeout : field.valueAsNumber;
              if (!Number.isSafeInteger(seconds) || seconds < 1) {
                field.value = String(timeoutSeconds);
                setError("settings.recording.invalidTimeout");
                return;
              }
              try {
                setRecordingTimeout(seconds);
                field.value = String(seconds);
                setTimeoutSeconds(seconds);
                setError("");
              } catch {
                field.value = String(timeoutSeconds);
                setError("settings.recording.saveFailed");
              }
            }} />
        </div>
      </SettingsRow>
      <SettingsRow title={t("settings.recording.shortcut")} description={t("settings.recording.shortcutHint")}>
        <SettingsToggle label={t("settings.recording.shortcut")} checked={shortcut} onChange={() => {
          try {
            setRightAltRecording(!shortcut);
            setShortcut(!shortcut);
            setError("");
          } catch { setError("settings.shortcutSaveFailed"); }
        }} />
      </SettingsRow>
      {window.piDesktop?.voicePointing && <SettingsRow title={t("settings.recording.pointing")} description={t("settings.recording.pointingHint")}>
        <SettingsToggle label={t("settings.recording.pointing")} checked={pointing} onChange={() => {
          try {
            setVoicePointing(!pointing);
            setPointing(!pointing);
            setError("");
          } catch { setError("settings.recording.saveFailed"); }
        }} />
      </SettingsRow>}
      {error && <div role="alert" className="shortcut-error">{t(error)}</div>}
    </SettingsCard>
  );
}
