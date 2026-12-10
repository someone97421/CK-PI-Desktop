import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {
  AppSettings,
  CommandShellCatalog,
  CommandShellId,
} from "@pi-desktop/shared";
import {
  MAX_LARGE_PASTE_THRESHOLD,
  MIN_LARGE_PASTE_THRESHOLD,
  normalizeLargePasteThreshold,
  MAX_ASK_TOOL_TIMEOUT_MINUTES,
  normalizeAskToolTimeoutMinutes,
  MAX_RUN_STATUS_REMINDER_MINUTES,
  normalizeRunStatusReminderMinutes,
  isProviderRetryCount,
  readProviderRetryCount,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { resolveContextUsageDisplay } from "../../lib/context-usage";
import { HelpIcon, Input, SegmentedControl, SettingsToggle } from "../../components/ui";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { useAppStore } from "../../stores/app-store";

/**
 * One settings decision: the title and its control on a single line.
 *
 * The explanation never occupies a permanent second line — it is reached from
 * the question mark beside the title, which keeps a card scannable (D601).
 * `detail` is the exception in kind, not in styling: a row that shows a live
 * value (the pinned default model) keeps it visible, because that is data the
 * user came to read, not prose explaining a switch.
 */
export function SettingsRow({
  title,
  description,
  detail,
  nested = false,
  children,
}: {
  title: string;
  /** Explanatory copy, revealed on demand from the help icon. */
  description?: string;
  /** Live row metadata that stays visible (not an explanation). */
  detail?: ReactNode;
  children: ReactNode;
  /**
   * A row that only exists while the row above it is on. It indents one step and
   * keeps its own control, so the dependency is visible without a second
   * explanation, and hiding it must never rewrite the value it holds.
   */
  nested?: boolean;
}) {
  return (
    <div className={nested ? "settings-row settings-row-nested" : "settings-row"}>
      <div className="settings-row-copy">
        <div className="settings-row-title">
          {title}
          {description ? <HelpIcon label={description} /> : null}
        </div>
        {detail ? <div className="settings-row-detail">{detail}</div> : null}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

export function SettingsRange({ label, valueText, min, max, step = 1, value, onChange }: {
  label: string;
  valueText?: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <input
      className="settings-range"
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      aria-label={label}
      aria-valuetext={valueText}
      style={{ "--settings-range-progress": (value - min) / (max - min) } as CSSProperties}
      onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
    />
  );
}

/**
 * A titled group of rows. `description` follows the same rule as a row's: it
 * explains the card, so it lives behind the heading's help icon. `action` is a
 * card-level control (for example a link to another Settings destination) and
 * belongs on the heading line, not among the rows.
 */
export function SettingsCard({
  title,
  description,
  action,
  children,
}: {
  title?: string;
  description?: string;
  /** Card-level control rendered at the end of the heading line. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="settings-card-block">
      {title ? (
        /*
          The help mark is the heading's sibling, not its child: a nested
          button joins the heading's accessible name, and a screen reader's
          list of headings should not read out every explanation.
        */
        <div
          className={
            action
              ? "settings-card-heading-row settings-card-heading-with-action"
              : "settings-card-heading-help"
          }
        >
          <div className="settings-card-heading-help">
            <h3 className="settings-card-heading">{title}</h3>
            {description ? <HelpIcon label={description} /> : null}
          </div>
          {action}
        </div>
      ) : null}
      <div className="settings-panel">{children}</div>
    </section>
  );
}

export function AppDisplayNameRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(settings.appDisplayName ?? "");

  useEffect(() => {
    setValue(settings.appDisplayName ?? "");
  }, [settings.appDisplayName]);

  const commit = () => {
    const next = value.trim();
    if (next === (settings.appDisplayName ?? "")) return;
    void saveSettings({ appDisplayName: next });
  };

  return (
    <SettingsRow title={t("settings.appDisplayName")} description={t("settings.appDisplayNameDesc")}>
      <Input
        value={value}
        placeholder={t("app.shellName")}
        maxLength={64}
        aria-label={t("settings.appDisplayName")}
        onChange={(event) => setValue(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.currentTarget.blur();
          }
        }}
      />
    </SettingsRow>
  );
}

export function CommandShellRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<CommandShellCatalog | null>(null);
  const [loadError, setLoadError] = useState(false);
  const showToast = useAppStore((state) => state.showToast);
  const [selectedOverride, setSelectedOverride] =
    useState<CommandShellId | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api
      .listCommandShells()
      .then((next) => {
        if (cancelled) return;
        setCatalog(next);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedId =
    selectedOverride ??
    catalog?.configuredId ??
    catalog?.effective?.id ??
    settings.defaultCommandShell ??
    "";
  const configuredChoice = catalog?.choices.find(
    (choice) => choice.id === catalog.configuredId,
  );
  const effectiveChoice = catalog?.effective;

  let effectiveStatus: string | null = null;
  if (catalog && !effectiveChoice && catalog.choices.length > 0) {
    effectiveStatus = t("settings.commandShellNoEffective");
  } else if (catalog && effectiveChoice) {
    if (!catalog.configuredId) {
      effectiveStatus = t("settings.commandShellDefault", {
        shell: effectiveChoice.label,
      });
    } else if (
      catalog.fallback ||
      catalog.configuredId !== effectiveChoice.id ||
      configuredChoice?.available === false
    ) {
      effectiveStatus = t("settings.commandShellFallback", {
        shell: effectiveChoice.label,
      });
    }
  }

  const onChange = async (value: string) => {
    if (!catalog || saving) return;
    const choice = catalog.choices.find((candidate) => candidate.id === value);
    if (!choice || !choice.available) return;
    setSaving(true);
    setSelectedOverride(choice.id);
    try {
      await saveSettings({ defaultCommandShell: choice.id });
      setCatalog((current) =>
        current
          ? {
              ...current,
              configuredId: choice.id,
              effective: choice,
              fallback: false,
            }
          : current,
      );
    } catch {
      setSelectedOverride(null);
      showToast(t("settings.commandShellSaveError"), { variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsRow title={t("settings.commandShell")}>
      <div
        className="settings-command-shell-control"
        aria-busy={saving || (!catalog && !loadError)}
      >
        {!catalog ? (
          <span className="settings-command-shell-state" role="status">
            {loadError
              ? t("settings.commandShellLoadError")
              : t("settings.commandShellLoading")}
          </span>
        ) : catalog.choices.length === 0 ? (
          <span className="settings-command-shell-state" role="status">
            {t("settings.commandShellNoChoices")}
          </span>
        ) : (
          <SettingsMenuSelect
            className="settings-command-shell-select"
            label={t("settings.commandShell")}
            value={selectedId}
            busy={saving}
            onChange={(value) => void onChange(value)}
            options={catalog.choices.map((choice) => ({
              id: choice.id,
              label: `${choice.label}${
                choice.available
                  ? ""
                  : ` - ${t("settings.commandShellUnavailable")}`
              }`,
              disabled: !choice.available,
            }))}
          />
        )}
        {effectiveStatus ? (
          <span className="settings-command-shell-status">{effectiveStatus}</span>
        ) : null}
      </div>
    </SettingsRow>
  );
}
export function LinkOpenTargetRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const current = settings.linkOpenTarget ?? "external";
  return (
    <SettingsRow title={t("settings.linkOpenTarget")}>
      <SegmentedControl
        value={current}
        onChange={(value) => void saveSettings({ linkOpenTarget: value })}
        options={[
          { value: "workpanel", label: t("settings.linkOpenTargetWorkpanel") },
          { value: "external", label: t("settings.linkOpenTargetExternal") },
        ]}
        label={t("settings.linkOpenTarget")}
        role="group"
      />
    </SettingsRow>
  );
}

/**
 * Which figure the composer context ring leads with (D398). Color thresholds
 * stay on remaining capacity in both modes, so "used" never repaints the
 * warning state.
 */
export function ContextUsageDisplayRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const current = resolveContextUsageDisplay(settings.contextUsageDisplay);
  return (
    <SettingsRow title={t("settings.contextUsageDisplay")}>
      <SegmentedControl
        value={current}
        onChange={(value) => void saveSettings({ contextUsageDisplay: value })}
        options={[
          { value: "remaining", label: t("settings.contextUsageDisplayRemaining") },
          { value: "used", label: t("settings.contextUsageDisplayUsed") },
        ]}
        label={t("settings.contextUsageDisplay")}
      />
    </SettingsRow>
  );
}

export function LargePasteThresholdRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const currentThreshold = normalizeLargePasteThreshold(
    settings.largePasteThreshold,
  );
  const [draft, setDraft] = useState(String(currentThreshold));
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    setDraft(String(currentThreshold));
  }, [currentThreshold]);

  const commit = async () => {
    const parsed = Number(draft.trim());
    const next =
      Number.isInteger(parsed) &&
      parsed >= MIN_LARGE_PASTE_THRESHOLD &&
      parsed <= MAX_LARGE_PASTE_THRESHOLD
        ? parsed
        : currentThreshold;
    setDraft(String(next));
    if (next === currentThreshold) {
      return;
    }
    try {
      await saveSettings({ largePasteThreshold: next });
    } catch {
      setDraft(String(currentThreshold));
      showToast(t("settings.largePasteThresholdSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsRow
      title={t("settings.largePasteThreshold")}
      description={t("settings.largePasteThresholdDesc")}
    >
      <div className="settings-number-control">
        <Input
          type="number"
          min={MIN_LARGE_PASTE_THRESHOLD}
          max={MAX_LARGE_PASTE_THRESHOLD}
          step={1}
          inputMode="numeric"
          value={draft}
          aria-label={t("settings.largePasteThreshold")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
    </SettingsRow>
  );
}

export function ProviderRetryCountRow({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const current = readProviderRetryCount(settings);
  const [draft, setDraft] = useState(String(current));
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => setDraft(String(current)), [current]);

  const commit = async () => {
    const count = draft.trim() === "" ? NaN : Number(draft);
    if (!isProviderRetryCount(count)) {
      setDraft(String(current));
      return;
    }
    setDraft(String(count));
    if (count === current) return;
    try {
      await saveSettings({ providerRetryCount: count });
    } catch {
      setDraft(String(current));
      showToast(t("settings.providerRetryCountSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsRow title={t("settings.providerRetryCount")} description={t("settings.providerRetryCountDesc")}>
      <div className="settings-number-control">
        <Input
          type="number" min={0} step={1} inputMode="numeric"
          aria-label={t("settings.providerRetryCount")} value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
    </SettingsRow>
  );
}

export function RunStatusReminderRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const current = normalizeRunStatusReminderMinutes(settings.runStatusReminderMinutes);
  const [draft, setDraft] = useState(String(current));
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    setDraft(String(current));
  }, [current]);

  const commit = async () => {
    const parsed = Number(draft.trim());
    const next =
      draft.trim() !== "" &&
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      parsed <= MAX_RUN_STATUS_REMINDER_MINUTES
        ? parsed
        : current;
    setDraft(String(next));
    if (next === current) return;
    try {
      await saveSettings({ runStatusReminderMinutes: next });
    } catch {
      setDraft(String(current));
      showToast(t("settings.runStatusReminderSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsRow
      title={t("settings.runStatusReminder")}
      description={t("settings.runStatusReminderDesc")}
    >
      <div className="settings-number-control">
        <Input
          type="number"
          min={0}
          max={MAX_RUN_STATUS_REMINDER_MINUTES}
          step={1}
          inputMode="numeric"
          value={draft}
          aria-label={t("settings.runStatusReminder")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
    </SettingsRow>
  );
}

export function AskToolTimeoutRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const current = normalizeAskToolTimeoutMinutes(settings.askToolTimeoutMinutes);
  const [draft, setDraft] = useState(String(current));
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    setDraft(String(current));
  }, [current]);

  const commit = async () => {
    const parsed = Number(draft.trim());
    const next =
      draft.trim() !== "" &&
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      parsed <= MAX_ASK_TOOL_TIMEOUT_MINUTES
        ? parsed
        : current;
    setDraft(String(next));
    if (next === current) return;
    try {
      await saveSettings({ askToolTimeoutMinutes: next });
    } catch {
      setDraft(String(current));
      showToast(t("settings.askToolTimeoutSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsRow
      title={t("settings.askToolTimeout")}
      description={t("settings.askToolTimeoutDesc")}
    >
      <div className="settings-number-control">
        <Input
          type="number"
          min={0}
          max={MAX_ASK_TOOL_TIMEOUT_MINUTES}
          step={1}
          inputMode="numeric"
          value={draft}
          aria-label={t("settings.askToolTimeout")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
    </SettingsRow>
  );
}

export function PreSendCompactRows({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const idleMinutes = settings.preSendCompactIdleMinutes ?? 0;
  const onModelChange = settings.preSendCompactOnModelChange ?? false;
  const [draft, setDraft] = useState(String(idleMinutes));
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => setDraft(String(idleMinutes)), [idleMinutes]);

  const showSaveError = () => showToast(t("settings.preSendCompactSaveError"), { variant: "error" });

  return (
    <>
      <SettingsRow title={t("settings.preSendCompactIdleMinutes")} description={t("settings.preSendCompactIdleMinutesDesc")}>
        <div className="settings-number-control">
          <Input
            type="number" min={0} step={1} inputMode="numeric"
            aria-label={t("settings.preSendCompactIdleMinutes")} value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={(event) => {
              const value = event.currentTarget.valueAsNumber;
              const next = Number.isSafeInteger(value) && value >= 0 ? value : idleMinutes;
              setDraft(String(next));
              if (next !== idleMinutes) void saveSettings({ preSendCompactIdleMinutes: next }).catch(showSaveError);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
          />
        </div>
      </SettingsRow>
      <SettingsRow title={t("settings.preSendCompactOnModelChange")} description={t("settings.preSendCompactOnModelChangeDesc")}>
        <SettingsToggle
          checked={onModelChange}
          label={t("settings.preSendCompactOnModelChange")}
          onChange={() => void saveSettings({ preSendCompactOnModelChange: !onModelChange }).catch(showSaveError)}
        />
      </SettingsRow>
    </>
  );
}
