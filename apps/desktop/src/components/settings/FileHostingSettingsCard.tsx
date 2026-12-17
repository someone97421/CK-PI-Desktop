import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FILE_HOSTING_HOSTS,
  FILE_HOSTING_NAMES,
  FILE_HOSTING_SECRET_REFS,
  IPC,
  LITTERBOX_EXPIRATIONS,
  normalizeFileHostingSettings,
  type AppSettings,
  type FileHostingHostId,
  type FileHostingTestResult,
  type NormalizedFileHostingSettings,
} from "@pi-desktop/shared";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { api, invoke } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { IconArrowDown, IconArrowUp, IconGripVertical } from "../icons";
import { Badge, Button, HelpIcon, Input, OverlayBackdrop, SettingsToggle, portalOverlay } from "../ui";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import "./FileHostingSettingsCard.css";

type CredentialHost = keyof typeof FILE_HOSTING_SECRET_REFS;
type CredentialStatus = "checking" | "missing" | "saved" | "unavailable";
type TestState = "running" | FileHostingTestResult;

function credentialsMissing(hostId: FileHostingHostId, userId: string, status: Record<CredentialHost, CredentialStatus>) {
  if (hostId === "imgbed") return status.imgbed === "missing";
  if (hostId !== "tflink") return false;
  return userId ? status.tflink === "missing" : status.tflink === "saved";
}

function BlurInput({ label, value, disabled, numeric, onCommit }: {
  label: string;
  value: string;
  disabled: boolean;
  numeric?: boolean;
  onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      aria-label={label}
      inputMode={numeric ? "numeric" : undefined}
      value={draft ?? value}
      disabled={disabled}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={() => {
        if (draft !== null && draft !== value) onCommit(draft.trim());
        setDraft(null);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
      }}
    />
  );
}

export function FileHostingSettingsCard({ settings }: { settings?: AppSettings }) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [open, setOpen] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const [pendingSettings, setPendingSettings] = useState<NormalizedFileHostingSettings | null>(null);
  const latestPending = useRef<NormalizedFileHostingSettings | null>(null);
  const writes = useRef(Promise.resolve());
  const dragging = useRef<FileHostingHostId | null>(null);
  const [dropTarget, setDropTarget] = useState<FileHostingHostId | null>(null);
  const [tests, setTests] = useState<Partial<Record<FileHostingHostId, TestState>>>({});
  const [secretStatus, setSecretStatus] = useState<Record<CredentialHost, CredentialStatus>>({
    tflink: "checking", imgbed: "checking",
  });
  const [secretDrafts, setSecretDrafts] = useState<Record<CredentialHost, string>>({ tflink: "", imgbed: "" });
  const [secretBusy, setSecretBusy] = useState<Record<CredentialHost, boolean>>({ tflink: false, imgbed: false });
  const [clearingCache, setClearingCache] = useState(false);
  const fileHosting = pendingSettings ?? normalizeFileHostingSettings(settings?.fileHosting);
  const disabled = !settings;

  const close = useCallback(() => {
    // 必须在卸载输入框之前失焦，让草稿进入同一条保存队列。
    const active = document.activeElement;
    if (active instanceof HTMLInputElement && dialog.current?.contains(active)) active.blur();
    setOpen(false);
    manageButton.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const root = dialog.current;
      if (!root || event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const menu = root.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"][aria-expanded="true"]');
      if (menu) {
        event.preventDefault();
        menu.click();
        return;
      }
      const controls = [...root.querySelectorAll<HTMLElement>("button:enabled, input:enabled, summary")]
        .filter((node) => node.tabIndex >= 0 && node.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (!root.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    // 使用冒泡阶段，让 AnchoredMenu 在捕获阶段优先处理 Escape。
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  useEffect(() => {
    let active = true;
    const check = async (id: CredentialHost) => {
      const status = await invoke<{ has: boolean }>(IPC.invoke.secretsHas, FILE_HOSTING_SECRET_REFS[id]).then(
        ({ has }) => has ? "saved" as const : "missing" as const,
        () => "unavailable" as const,
      );
      if (active) setSecretStatus((current) => ({ ...current, [id]: status }));
    };
    void check("tflink");
    void check("imgbed");
    return () => { active = false; };
  }, []);

  const reportError = (error: unknown) => {
    showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
  };

  const save = (update: (current: NormalizedFileHostingSettings) => NormalizedFileHostingSettings) => {
    const current = useAppStore.getState().settings;
    if (!current) return;
    const next = normalizeFileHostingSettings(update(latestPending.current ?? normalizeFileHostingSettings(current.fileHosting)));
    latestPending.current = next;
    setPendingSettings(next);
    // Keep blur and the following click in order, even if the first write is still pending.
    writes.current = writes.current.then(async () => {
      await api.setSettings({ fileHosting: next });
      useAppStore.setState((state) => state.settings ? { settings: { ...state.settings, fileHosting: next } } : state);
    }).catch(reportError).finally(() => {
      if (latestPending.current === next) {
        latestPending.current = null;
        setPendingSettings(null);
      }
    });
  };

  const moveHost = (id: FileHostingHostId, targetId: FileHostingHostId) => {
    save((current) => {
      const from = current.hosts.findIndex((host) => host.id === id);
      const to = current.hosts.findIndex((host) => host.id === targetId);
      const hosts = current.hosts.slice();
      hosts.splice(to, 0, ...hosts.splice(from, 1));
      return { ...current, hosts };
    });
  };

  const clearCache = async () => {
    setClearingCache(true);
    try {
      await api.clearFileHostingCache();
      showToast(t("settings.fileHostingCacheCleared"), { variant: "success" });
    } catch (error) {
      reportError(error);
    } finally {
      setClearingCache(false);
    }
  };

  const changeSecret = async (id: CredentialHost, action: "save" | "clear") => {
    const secretRef = FILE_HOSTING_SECRET_REFS[id];
    const value = secretDrafts[id].trim();
    if (action === "save" && !value) return;
    setSecretBusy((current) => ({ ...current, [id]: true }));
    try {
      if (action === "save") await invoke(IPC.invoke.secretsSet, { secretRef, value });
      else await invoke(IPC.invoke.secretsDelete, secretRef);
      setSecretStatus((current) => ({ ...current, [id]: action === "save" ? "saved" : "missing" }));
      setSecretDrafts((current) => ({ ...current, [id]: "" }));
      try {
        await api.clearFileHostingCache();
      } catch {
        showToast(t("settings.fileHostingCredentialCacheError"), { variant: "error" });
      }
    } catch {
      showToast(t(action === "save" ? "settings.fileHostingSecretSaveError" : "settings.fileHostingSecretClearError"), { variant: "error" });
    } finally {
      setSecretBusy((current) => ({ ...current, [id]: false }));
    }
  };

  const testBlocked = (id: FileHostingHostId, current: NormalizedFileHostingSettings) => {
    if (id !== "tflink" && id !== "imgbed") return false;
    return secretBusy[id] || secretStatus[id] === "checking" || secretStatus[id] === "unavailable"
      || credentialsMissing(id, current.tflink.userId, secretStatus);
  };

  const testHost = async (hostId: FileHostingHostId) => {
    const current = latestPending.current ?? fileHosting;
    if (testBlocked(hostId, current)) return;
    setTests((previous) => ({ ...previous, [hostId]: "running" }));
    const start = performance.now();
    let result: FileHostingTestResult;
    try {
      result = await api.testFileHosting({ hostId, settings: current });
    } catch (error) {
      result = { ok: false, elapsedMs: Math.round(performance.now() - start), error: error instanceof Error ? error.message : String(error) };
    }
    setTests((previous) => ({ ...previous, [hostId]: result }));
  };

  const credentialRow = (id: CredentialHost) => {
    const name = FILE_HOSTING_NAMES[id];
    const label = t("settings.fileHostingToken", { name });
    const status = secretStatus[id];
    const locked = disabled || status === "checking" || secretBusy[id] || tests[id] === "running";
    return (
      <SettingsRow title={label} description={t("settings.fileHostingTokenHint")} detail={t(`settings.fileHostingCredential_${status}`)}>
        <div className="file-hosting-actions">
          <Input
            aria-label={label}
            type="password"
            autoComplete="new-password"
            value={secretDrafts[id]}
            disabled={locked}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setSecretDrafts((current) => ({ ...current, [id]: value }));
            }}
          />
          <Button type="button" variant="secondary" size="sm" disabled={locked || !secretDrafts[id].trim()} onClick={() => void changeSecret(id, "save")}>
            {t("settings.fileHostingSaveToken")}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={locked || status === "missing"} onClick={() => void changeSecret(id, "clear")}>
            {t("settings.fileHostingClearToken")}
          </Button>
        </div>
      </SettingsRow>
    );
  };

  const recommended = fileHosting.hosts.every((host, index) => host.id === FILE_HOSTING_HOSTS[index]);
  const manager = open && (
    <div ref={dialog} className="dialog file-hosting-dialog" role="dialog" aria-modal="true"
      aria-labelledby="file-hosting-title" onClick={(event) => event.stopPropagation()}>
      <div className="vendor-account-head">
        <h3 id="file-hosting-title" className="vendor-account-title">{t("settings.fileHostingTitle")}</h3>
        <Button type="button" variant="ghost" size="sm" autoFocus onClick={close}>{t("settings.close")}</Button>
      </div>
      <div className="file-hosting-settings">
        <SettingsRow title={t("settings.fileHostingEnable")} description={t("settings.fileHostingPublicHint")}>
          <SettingsToggle checked={fileHosting.enabled} label={t("settings.fileHostingEnable")} disabled={disabled}
            onChange={() => save((current) => ({ ...current, enabled: !current.enabled }))} />
        </SettingsRow>
        <SettingsRow title={t("settings.fileHostingOrder")} description={t("settings.fileHostingOrderHint")}>
          <Button type="button" variant="ghost" size="sm" disabled={disabled || recommended} onClick={() => save((current) => ({
            ...current,
            hosts: current.hosts.slice().sort((a, b) => FILE_HOSTING_HOSTS.indexOf(a.id) - FILE_HOSTING_HOSTS.indexOf(b.id)),
          }))}>
            {t("settings.fileHostingResetOrder")}
          </Button>
        </SettingsRow>
        <ol className="file-hosting-hosts" aria-label={t("settings.fileHostingOrder")}>
          {fileHosting.hosts.map(({ id, enabled }, index) => {
            const name = FILE_HOSTING_NAMES[id];
            const directions = [
              { target: fileHosting.hosts[index - 1], label: t("settings.fileHostingMoveUp", { name }), Icon: IconArrowUp },
              { target: fileHosting.hosts[index + 1], label: t("settings.fileHostingMoveDown", { name }), Icon: IconArrowDown },
            ];
            const needsSetup = credentialsMissing(id, fileHosting.tflink.userId, secretStatus);
            const test = tests[id];
            const resultHint = test && test !== "running" ? [test.error, test.cleanupError].filter(Boolean).join("\n") : "";
            return (
              <li className="file-hosting-host" key={id} data-drop-target={dropTarget === id || undefined}
                onDragOver={(event) => {
                  if (dragging.current === null || dragging.current === id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDropTarget(id);
                }}
                onDragLeave={(event) => {
                  if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                  setDropTarget((current) => current === id ? null : current);
                }}
                onDrop={(event) => {
                  const source = dragging.current;
                  if (!source || source === id) return;
                  event.preventDefault();
                  dragging.current = null;
                  setDropTarget(null);
                  moveHost(source, id);
                }}>
                <span className="file-hosting-grip" aria-hidden="true" draggable={!disabled}
                  onDragStart={(event) => {
                    dragging.current = id;
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", id);
                  }}
                  onDragEnd={() => {
                    dragging.current = null;
                    setDropTarget(null);
                  }}>
                  <IconGripVertical size={16} />
                </span>
                <SettingsRow title={name} detail={
                  <span className="file-hosting-result" role="status">
                    {needsSetup && <span>{t("settings.fileHostingNeedsSetup")}</span>}
                    {test === "running" && <span>{t("settings.fileHostingTesting")}</span>}
                    {test && test !== "running" && <>
                      <span>{t(test.ok ? "settings.fileHostingTestPassed" : "settings.fileHostingTestFailed", { ms: test.elapsedMs })}</span>
                      {test.cleanup && <span>{t(`settings.fileHostingCleanup_${test.cleanup}`)}</span>}
                      {resultHint && <HelpIcon label={resultHint} />}
                    </>}
                  </span>
                }>
                  <div className="file-hosting-actions">
                    {directions.map(({ target, label, Icon }) => (
                      <Button key={label} type="button" variant="ghost" size="sm" className="file-hosting-move"
                        aria-label={label} title={label} disabled={disabled} aria-disabled={!target}
                        onClick={(event) => {
                          if (!target) return;
                          const button = event.currentTarget;
                          moveHost(id, target.id);
                          if (event.detail === 0) requestAnimationFrame(() => {
                            if (document.activeElement === document.body) button.focus();
                          });
                        }}>
                        <Icon size={15} aria-hidden="true" />
                      </Button>
                    ))}
                    <Button type="button" variant="ghost" size="sm" className="file-hosting-test"
                      aria-label={t("settings.fileHostingTestHost", { name })}
                      aria-disabled={testBlocked(id, fileHosting)} disabled={disabled || test === "running"}
                      onClick={() => void testHost(id)}>
                      {t("settings.fileHostingTest")}
                    </Button>
                    <SettingsToggle checked={enabled} label={name} disabled={disabled} onChange={() => save((current) => ({
                      ...current,
                      hosts: current.hosts.map((host) => host.id === id ? { ...host, enabled: !host.enabled } : host),
                    }))} />
                  </div>
                </SettingsRow>
              </li>
            );
          })}
        </ol>
        <SettingsDisclosure title={t("settings.fileHostingParameters")} className="file-hosting-parameters">
          <SettingsRow title={t("settings.fileHostingTfLinkUserId")} description={t("settings.fileHostingTfLinkHint")}>
            <BlurInput label={t("settings.fileHostingTfLinkUserId")} value={fileHosting.tflink.userId} disabled={disabled}
              onCommit={(userId) => save((current) => ({ ...current, tflink: { userId } }))} />
          </SettingsRow>
          {credentialRow("tflink")}
          <SettingsRow title={t("settings.litterboxExpiration")} description={t("settings.litterboxExpirationHint")}>
            <SettingsMenuSelect
              label={t("settings.litterboxExpiration")}
              value={fileHosting.litterbox.expiration}
              disabled={disabled}
              onChange={(value) => {
                const expiration = LITTERBOX_EXPIRATIONS.find((item) => item === value);
                if (expiration) save((current) => ({ ...current, litterbox: { ...current.litterbox, expiration } }));
              }}
              options={LITTERBOX_EXPIRATIONS.map((expiration) => ({ id: expiration, label: t(`settings.litterboxExpiration${expiration}`) }))}
            />
          </SettingsRow>
          {credentialRow("imgbed")}
          <SettingsRow title={t("settings.fileHostingImgbedDir")}>
            <BlurInput label={t("settings.fileHostingImgbedDir")} value={fileHosting.imgbed.dir} disabled={disabled}
              onCommit={(dir) => save((current) => ({ ...current, imgbed: { ...current.imgbed, dir } }))} />
          </SettingsRow>
          <SettingsRow title={t("settings.fileHostingImgbedRandomPath")}>
            <SettingsToggle checked={fileHosting.imgbed.randomPath} label={t("settings.fileHostingImgbedRandomPath")} disabled={disabled}
              onChange={() => save((current) => ({ ...current, imgbed: { ...current.imgbed, randomPath: !current.imgbed.randomPath } }))} />
          </SettingsRow>
          <SettingsRow title={t("settings.fileHostingCacheHours")} description={t("settings.fileHostingCacheHint")}>
            <div className="file-hosting-actions">
              <BlurInput label={t("settings.fileHostingCacheHours")} value={String(fileHosting.cacheHours)} disabled={disabled} numeric
                onCommit={(value) => {
                  const cacheHours = Number(value);
                  if (!/^\d+$/.test(value) || !Number.isSafeInteger(cacheHours) || cacheHours <= 0) {
                    showToast(t("settings.fileHostingInvalidCacheHours"), { variant: "error" });
                    return;
                  }
                  save((current) => ({ ...current, cacheHours }));
                }} />
              <Button type="button" variant="ghost" size="sm" disabled={disabled || clearingCache} onClick={() => void clearCache()}>
                {t("settings.fileHostingClearCache")}
              </Button>
            </div>
          </SettingsRow>
        </SettingsDisclosure>
      </div>
    </div>
  );

  return (
    <SettingsCard>
      <div className="file-hosting-summary">
        <SettingsRow title={t("settings.fileHostingTitle")}>
          {settings && (
            <Badge tone={fileHosting.enabled ? "success" : "neutral"}>
              {t(fileHosting.enabled ? "settings.fileHostingEnabled" : "settings.fileHostingDisabled")}
            </Badge>
          )}
          <Button ref={manageButton} type="button" size="sm" aria-haspopup="dialog" disabled={disabled} onClick={() => setOpen(true)}>
            {t("settings.fileHostingManage")}
          </Button>
        </SettingsRow>
      </div>
      {manager && portalOverlay(
        <OverlayBackdrop className="overlay" role="presentation" onClick={close}>
          {manager}
        </OverlayBackdrop>
      )}
    </SettingsCard>
  );
}
