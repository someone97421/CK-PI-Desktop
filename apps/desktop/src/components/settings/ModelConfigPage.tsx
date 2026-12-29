/**
 * Model configuration tab: AI services, default models, Jev and image models,
 * and the models.dev enrichment snapshot status.
 *
 * API services, plugin-declared services and vendor subscription accounts
 * share one list (D625). An account row still lives and dies through the
 * vendor-account editor and `deleteOauthAccount`, never the provider CRUD.
 *
 * The default picker lists each configured model, while provider rows use
 * `models[0]` as the provider's quick default. Editing the default provider
 * preserves `settings.defaultModelId` while that model remains configured, and
 * adding a provider claims the chat or image default only while none resolves.
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  imageGenerationBindings,
  isImageOnlyChatModel,
  modelWireIdsEqual,
  sessionThinkingMenuLevels,
  type ImageGenerationBinding,
  type ModelBinding,
  type ModelInfo,
  type ProviderPublic,
} from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { api } from "../../lib/api";
import { flushSettingsWrites, saveSettingsPatch } from "../../lib/settings-save";
import { providerThinkingLevels } from "../../lib/session-thinking";
import { thinkingLevelForProvider, thinkingProviderForModel } from "../../features/chat/composer/model";
import { providerDisplayName, providerSearchText } from "../../lib/provider-display";
import { useRowBusy } from "../../hooks/use-row-busy";
import { Button, Input, cx } from "../ui";
import {
  IconCheck,
  IconChevronDown,
  IconConfig,
  IconDownload,
  IconFolderOpen,
  IconPlus,
  IconServer,
  IconSearch,
} from "../icons";
import { AnchoredMenu } from "./AnchoredMenu";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import {
  defaultModelOptions,
  displayedDefaultModelId,
  providerOffersModel,
  type DefaultModelOption,
  keepsAppDefaultModel,
  providerServesChatModels,
} from "./default-model";
import {
  imageGenerationPickerCandidates,
  isImageGenerationPickerCandidate,
  planImageGenerationDefaults,
} from "./image-generation-default";
import { copyProviderConfiguration, type ProviderCopyDraft } from "./provider-copy";
import { ImageGenerationModelRow } from "./ImageGenerationModelRow";
import { OAuthLoginDialog } from "./OAuthLoginDialog";
import { ProviderSetupDialog } from "./ProviderSetupDialog";
import { CapabilityToolbar } from "./AgentCapabilityLayout";
import { ServiceList } from "./ServiceList";
import { serviceRowKind } from "./service-row-status";
import { useVendorAccounts } from "./useVendorAccounts";
import { VendorAccountDialog, type VendorAccountForm } from "./VendorAccountDialog";
import { ModelConfigImportPanel } from "../../features/settings/imports/ModelConfigImportPanel";
import { ImportToggleButton } from "../../features/settings/import-workbench";
import { JevSettingsCard } from "./JevSettingsCard";
import { FileHostingSettingsCard } from "./FileHostingSettingsCard";
import { JEV_SERVICE } from "./service-catalog";
import { isPluginCatalogSetupForProvider } from "./provider-setup-mode";

/**
 * A row of the context-compaction picker: the follow entry, which names the
 * main model, or one model a ready provider configures.
 */
type CompactionModelRow =
  | { kind: "follow" }
  | { kind: "model"; provider: ProviderPublic; modelId: string };

/** The follow entry comes first, then the same list the default picker offers. */
function compactionModelRows(
  options: readonly DefaultModelOption[],
): CompactionModelRow[] {
  return [
    { kind: "follow" },
    ...options.map(({ provider, modelId }) => ({
      kind: "model" as const,
      provider,
      modelId,
    })),
  ];
}

type CatalogStatus = {
  loaded: boolean;
  source: "bundled" | "remote" | "empty";
  catalogPath: string;
  fetchedAt?: string;
  providerCount: number;
  modelCount: number;
  lastError?: string;
};

const sameWireId = modelWireIdsEqual;

function chatModelOptions(
  providers: readonly ProviderPublic[],
  imageModels: readonly ImageGenerationBinding[],
  discovered?: Record<string, readonly ModelInfo[] | undefined>,
) {
  return defaultModelOptions(providers, imageModels, discovered);
}

export function ModelConfigPage() {
  const { t, i18n } = useTranslation();
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const settings = useAppStore((s) => s.settings);
  const refreshProviders = useAppStore((s) => s.refreshProviders);
  const showToast = useAppStore((s) => s.showToast);

  // null = closed, "" = add flow, provider id = edit flow.
  const [copyDraft, setCopyDraft] = useState<ProviderCopyDraft | null>(null);
  const [setupFor, setSetupFor] = useState<string | null>(null);
  const [pickingDefault, setPickingDefault] = useState(false);
  const [defaultModelQuery, setDefaultModelQuery] = useState("");
  const [pickingCompaction, setPickingCompaction] = useState(false);
  const [compactionModelQuery, setCompactionModelQuery] = useState("");
  // Jev 卡片沿用添加服务对话框，并在密钥保存后刷新状态。
  const [pluginCatalogSetup, setPluginCatalogSetup] = useState<{
    providerId: string;
    pluginName: string;
  } | null>(null);

  const [jevSetup, setJevSetup] = useState(false);
  const [jevStatusRevision, setJevStatusRevision] = useState(0);
  // One busy key per provider row: a settle elsewhere on the page must not
  // re-arm a row whose own request is still in flight, and a busy row does
  // not lock the others (the same contract the capability pages pin).
  const rowBusy = useRowBusy();
  const testingRows = useRowBusy();
  const [changingImageModel, setChangingImageModel] = useState(false);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  // Export/import share one flag: both open a modal file dialog.
  const [transferBusy, setTransferBusy] = useState<"export" | "import" | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  /** 导出用户自己管理的提供商配置。 */
  const exportProviders = async () => {
    if (transferBusy) return;
    setTransferBusy("export");
    try {
      const result = await api.exportProviderConfig();
      if (result.canceled) return;
      if (!result.ok) throw new Error(result.error ?? "export failed");
      showToast(
        t("settings.exportProvidersDone", {
          count: result.count,
          keys: result.withCredentials,
        }),
        { variant: "success" },
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setTransferBusy(null);
    }
  };

  const importProviders = async () => {
    if (transferBusy) return;
    setTransferBusy("import");
    try {
      await flushSettingsWrites();
      const result = await api.importProviderConfig();
      if (result.canceled) return;
      await refreshProviders();
      useAppStore.setState({ settings: await api.getSettings() });
      showToast(
        t("settings.importProvidersDone", {
          created: result.created,
          updated: result.updated,
          failed: result.failed,
        }),
        { variant: result.failed > 0 ? "error" : "success" },
      );
      if (result.errors.length > 0) {
        showToast(result.errors.slice(0, 3).join("; "), { variant: "error" });
      }
      if (result.warnings.length > 0) showToast(result.warnings.slice(0, 3).join("；"), { variant: "info" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setTransferBusy(null);
    }
  };
  const [providerSearch, setProviderSearch] = useState("");
  const {
    vendors,
    accountFor,
    login,
    busyAccountId,
    savingAccount,
    startLogin,
    finishLogin,
    closeLogin,
    removeAccount,
    saveAccount,
  } = useVendorAccounts();
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const result = await api.modelCatalogStatus();
        setCatalogStatus(result.status);
      } catch {
        // The status line simply stays hidden when the catalog cannot report.
        setCatalogStatus(null);
      }
    })();
  }, []);

  const imageGenerationCandidates = useMemo(
    () => imageGenerationPickerCandidates(
      settings?.imageGenerationModels,
      settings?.imageGeneration,
      providers,
    ),
    [settings?.imageGenerationModels, settings?.imageGeneration, providers],
  );
  // One readiness rule for the picker, the provider rows and the add-provider
  // guard: both call `providerServesChatModels`.
  const providerReady = (provider: ProviderPublic) =>
    providerServesChatModels(provider, imageGenerationCandidates, providerModels);

  const readyProviders = providers.filter(providerReady);
  const defaultModelOptionsList = defaultModelOptions(readyProviders, imageGenerationCandidates, providerModels);
  /*
    The compaction picker offers the follow entry plus the same configured
    models the default picker lists, filtered locally like every other picker.
  */
  const compactionQuery = compactionModelQuery.trim().toLowerCase();
  const visibleCompactionModelRows = compactionModelRows(
    defaultModelOptionsList,
  ).filter((row) => {
    if (!compactionQuery) return true;
    const haystack =
      row.kind === "follow"
        ? t("settings.compactionModelFollow")
        : `${row.provider.name} ${row.modelId}`;
    return haystack.toLowerCase().includes(compactionQuery);
  });
  const visibleDefaultModelOptions = useMemo(() => {
    const query = defaultModelQuery.trim().toLowerCase();
    if (!query) return defaultModelOptionsList;
    return defaultModelOptionsList.filter(({ provider, modelId }) =>
      `${providerSearchText(provider)} ${modelId}`.toLowerCase().includes(query),
    );
  }, [defaultModelOptionsList, defaultModelQuery]);


  if (!settings) return null;

  const defaultProvider =
    providers.find((provider) => provider.id === settings.defaultProviderId) ?? null;
  const editingProvider =
    setupFor ? providers.find((provider) => provider.id === setupFor) ?? null : null;
  const editingAccount = editingAccountId
    ? providers.find((provider) => provider.id === editingAccountId) ?? null
    : null;
  const effectiveDefaultModelId = settings.defaultModelId?.trim() ||
    (defaultProvider ? defaultModelOptions([defaultProvider], imageGenerationCandidates, providerModels)[0]?.modelId : undefined);
  const defaultProviderReady = defaultProvider !== null && providerReady(defaultProvider) &&
    defaultModelOptions([defaultProvider], imageGenerationCandidates, providerModels).some(({ modelId }) =>
      modelWireIdsEqual(modelId, effectiveDefaultModelId ?? ""));
  /*
    Compaction follows the main model until both fields name a provider and one
    of its models. A pin is only runnable while that provider is still ready and
    still offers the model; otherwise the stored value stays on screen as
    configured so the row can be reset deliberately instead of silently.
  */
  const compactionPinned = !!settings.compactionProviderId && !!settings.compactionModelId;
  const compactionModelId = settings.compactionModelId ?? "";
  const compactionProvider =
    providers.find((provider) => provider.id === settings.compactionProviderId) ?? null;
  const compactionProviderLabel =
    compactionProvider?.name ?? settings.compactionProviderId ?? "";
  const compactionPinRunnable =
    compactionPinned &&
    compactionProvider !== null &&
    providerReady(compactionProvider) &&
    providerOffersModel(compactionProvider, compactionModelId) &&
    !isImageOnlyChatModel(imageGenerationCandidates, compactionProvider.id, compactionModelId,
      providerModels[compactionProvider.id]?.find((model) => sameWireId(model.modelId, compactionModelId)));

  const thinkingLevelRow = (
    field: "defaultThinkingLevel" | "compactionThinkingLevel",
    provider: ProviderPublic,
    modelId: string,
  ) => {
    const capabilities = thinkingProviderForModel(provider, modelId, providerModels[provider.id]);
    const levels = sessionThinkingMenuLevels(providerThinkingLevels(capabilities));
    if (levels.length <= 1) return null;
    const isDefault = field === "defaultThinkingLevel";
    const label = t(isDefault ? "settings.defaultModelThinkingLevel" : "settings.compactionThinkingLevel");
    const level = settings[field];
    return (
      <div className="settings-row">
        <div className="settings-row-copy">
          <div className="settings-row-title">{label}</div>
        </div>
        <SettingsMenuSelect
          label={label}
          value={isDefault && level == null ? "inherit" : thinkingLevelForProvider(capabilities, level)}
          options={[
            ...(isDefault ? [{ id: "inherit", label: t("settings.thinkingModelDefault") }] : []),
            ...levels.map((id) => ({ id, label: id === "omit" ? t("settings.reasoningEffortOmit") : id })),
          ]}
          onChange={(id) => {
            const next = levels.find((candidate) => candidate === id) ?? null;
            void saveSettingsPatch({ [field]: next }).catch((error) => {
              showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
            });
          }}
        />
      </div>
    );
  };

  const setDefaultModel = async (provider: ProviderPublic, modelId: string) => {
    if (isImageOnlyChatModel(
      imageGenerationBindings(
        useAppStore.getState().settings?.imageGenerationModels,
        useAppStore.getState().settings?.imageGeneration,
      ),
      provider.id,
      modelId,
      providerModels[provider.id]?.find((model) => sameWireId(model.modelId, modelId)),
    )) return;
    if (!rowBusy.begin(provider.id)) return;
    try {
      const sameBinding = provider.id === settings.defaultProviderId &&
        modelWireIdsEqual(modelId, effectiveDefaultModelId ?? "");
      await saveSettingsPatch({
        defaultProviderId: provider.id,
        defaultModelId: modelId,
        ...(!sameBinding && { defaultThinkingLevel: null }),
      });
      await refreshProviders();
      showToast(t("settings.defaultUpdated"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      rowBusy.end(provider.id);
      setPickingDefault(false);
    }
  };

  /**
   * `null` returns the compaction row to following the main model. Following is
   * written as two empty strings rather than omitted keys: the host merges
   * incoming settings over the stored object, so a missing key would leave the
   * previous pin in place.
   */
  const setCompactionModel = async (
    provider: ProviderPublic | null,
    modelId: string,
  ) => {
    const busyKey = provider?.id ?? "compaction:follow";
    if (!rowBusy.begin(busyKey)) return;
    try {
      const sameBinding = provider && provider.id === settings.compactionProviderId &&
        modelWireIdsEqual(modelId, compactionModelId);
      await saveSettingsPatch({
        compactionProviderId: provider?.id ?? "",
        compactionModelId: provider ? modelId : "",
        ...(!sameBinding && { compactionThinkingLevel: null }),
      });
      showToast(t("settings.compactionModelUpdated"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      rowBusy.end(busyKey);
      setPickingCompaction(false);
    }
  };

  /**
   * Preserve the selected app defaults unless they were removed from the
   * provider or no longer resolve, and let a newly added provider claim a
   * default only while none resolves.
   */
  const afterSaved = async (
    saved: ProviderPublic,
    models: ModelBinding[],
    imageModelIds?: string[],
  ) => {
    const firstModelId = models.find((model) =>
      !isImageOnlyChatModel(
        imageGenerationCandidates,
        saved.id,
        model.id,
        providerModels[saved.id]?.find((entry) => sameWireId(entry.modelId, model.id)),
      ),
    )?.id;
    try {
      if (pluginCatalogSetup?.providerId === saved.id) {
        const defaultsProviders = [...providers.filter((provider) => provider.id !== saved.id), saved];
        const keepsCurrentDefault = keepsAppDefaultModel(
          defaultsProviders,
          settings.defaultProviderId,
          settings.defaultModelId,
          imageGenerationCandidates,
          providerModels,
        );
        if (!keepsCurrentDefault && firstModelId) {
          const nextSettings = {
            ...settings,
            defaultProviderId: saved.id,
            defaultModelId: firstModelId,
            defaultThinkingLevel: null,
          };
          await api.setSettings(nextSettings);
          useAppStore.setState({ settings: nextSettings });
        }
        showToast(t("settings.pluginProviderKeySaved"), { variant: "success" });
      } else if (imageModelIds !== undefined) {
        const current = await api.getSettings();
        const plan = planImageGenerationDefaults(
          current,
          saved.id,
          imageModelIds,
          [...providers.filter((provider) => provider.id !== saved.id), saved],
          current.imageGeneration?.providerId === saved.id &&
            (!imageModelIds.some((id) => modelWireIdsEqual(id, current.imageGeneration?.modelId ?? "")) ||
              !models.some((model) => modelWireIdsEqual(model.id, current.imageGeneration?.modelId ?? ""))),
        );
        const nextSettings = {
          ...current,
          ...plan,
        };
        // The image bindings this save writes are `plan.imageGenerationModels`,
        // so the new marking is judged from post-save state — never from the
        // pre-save `imageGenerationCandidates` memo, which cannot see what this
        // save just marked (#2304 review). A dual-capability model keeps its
        // chat default; only a default this save left unable to chat is
        // migrated, and only to a chat model the saved provider still serves.
        // With no replacement the stored default is left exactly as saved —
        // the image picker and the chat menus stay the user's own choices.
        const savedChatOptions = chatModelOptions(
          [saved],
          plan.imageGenerationModels,
          providerModels,
        );
        const migratableDefault =
          current.defaultProviderId === saved.id && !!current.defaultModelId?.trim() &&
          !savedChatOptions.some(({ modelId }) =>
            sameWireId(modelId, current.defaultModelId ?? ""),
          );
        if (migratableDefault) {
          const replacement = savedChatOptions.find(
            ({ modelId }) => !sameWireId(modelId, current.defaultModelId ?? ""),
          );
          if (replacement) {
            nextSettings.defaultProviderId = saved.id;
            nextSettings.defaultModelId = replacement.modelId;
            nextSettings.defaultThinkingLevel = null;
          }
        }
        await api.setSettings(nextSettings);
        useAppStore.setState({ settings: nextSettings });
        showToast(t(editingProvider ? "settings.providerUpdated" : "settings.providerSaved"), {
          variant: "success",
        });
      } else if (copyDraft) {
        showToast(t("settings.providerSaved"), { variant: "success" });
      } else if (!editingProvider) {
        // A freshly added provider must not take over the app default: whatever
        // the user already picked keeps running — as long as that default's own
        // provider is still runnable — until they change it themselves.
        const keepsCurrentDefault = keepsAppDefaultModel(
          providers,
          settings.defaultProviderId,
          settings.defaultModelId,
          imageGenerationCandidates,
          providerModels,
        );
        if (!keepsCurrentDefault && firstModelId) {
          await api.setSettings({
            ...settings,
            defaultProviderId: saved.id,
            defaultModelId: firstModelId ?? "",
            defaultThinkingLevel: null,
          });
        }
        showToast(t("settings.providerSaved"), { variant: "success" });
      } else {
        showToast(t("settings.providerUpdated"), { variant: "success" });
      }
      setSetupFor(null);
      setCopyDraft(null);
      setPluginCatalogSetup(null);
      await refreshProviders();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    }
  };

  const setImageGenerationDefault = async (binding: ImageGenerationBinding) => {
    setChangingImageModel(true);
    try {
      const current = await api.getSettings();
      // 读取保存时最新的账号列表，与生图选择器使用同一候选整理规则。
      const candidates = imageGenerationPickerCandidates(
        current.imageGenerationModels,
        current.imageGeneration,
        useAppStore.getState().providers,
      );
      if (!isImageGenerationPickerCandidate(candidates, binding.providerId, binding.modelId)) {
        // The row offered this binding when it rendered, but the settings read
        // above no longer lists it: another window, another agent or a
        // concurrent provider edit changed the candidates in between. Report
        // the refusal instead of returning silently — a pick that keeps the
        // previous default with no message reads as a broken menu, and the
        // runtime would reject the binding on the next request anyway.
        showToast(t("settings.imageModelSaveFailed"), { variant: "error" });
        return;
      }
      const nextSettings = { ...current, imageGeneration: binding };
      await api.setSettings(nextSettings);
      useAppStore.setState({ settings: nextSettings });
      showToast(t("settings.imageModelSelected"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      setChangingImageModel(false);
    }
  };

  const toggleEnabled = async (provider: ProviderPublic) => {
    if (!rowBusy.begin(provider.id)) return;
    try {
      await api.updateProvider({ id: provider.id, enabled: !provider.enabled });
      await refreshProviders();
      showToast(
        t(provider.enabled ? "settings.providerDisabled" : "settings.providerEnabled"),
        { variant: "success" },
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      rowBusy.end(provider.id);
    }
  };

  const removeProvider = async (provider: ProviderPublic) => {
    if (!rowBusy.begin(provider.id)) return;
    try {
      await api.deleteProvider(provider.id);
      await refreshProviders();
      showToast(t("settings.providerRemoved"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      rowBusy.end(provider.id);
    }
  };

  /** Resolves true once the key is stored, so the row can close its entry. */
  const saveProviderKey = async (provider: ProviderPublic, value: string) => {
    if (!rowBusy.begin(provider.id)) return false;
    try {
      await api.setProviderSecret({ id: provider.id, secretValue: value });
      await refreshProviders();
      showToast(
        t(value.trim() ? "settings.pluginProviderKeySaved" : "settings.pluginProviderKeyRemoved"),
        { variant: "success" },
      );
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
      return false;
    } finally {
      rowBusy.end(provider.id);
    }
  };

  const saveEditingAccount = async (provider: ProviderPublic, form: VendorAccountForm) => {
    if (await saveAccount(provider, form)) setEditingAccountId(null);
  };

  const testProvider = async (provider: ProviderPublic) => {
    if (!rowBusy.begin(provider.id)) return;
    testingRows.begin(provider.id);
    try {
      const result = (await api.testProvider(provider.id)) as {
        ok?: boolean;
        message?: string;
        status?: number;
      };
      if (result?.ok) {
        showToast(t("settings.testOk"), { variant: "success" });
      } else {
        showToast(
          result?.message ||
            (result?.status
              ? t("settings.testFailedStatus", { status: result.status })
              : t("settings.testFailed")),
          { variant: "error" },
        );
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      rowBusy.end(provider.id);
      testingRows.end(provider.id);
    }
  };

  const refreshCatalog = async () => {
    setRefreshingCatalog(true);
    try {
      const result = await api.refreshModelCatalog();
      setCatalogStatus(result.status);
      await refreshProviders();
      if (result.refreshed) {
        showToast(t("settings.modelCatalogUpdated"), { variant: "success" });
      } else {
        showToast(result.status.lastError || t("settings.modelCatalogUpdateFailed"), {
          variant: "error",
        });
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const catalogSourceLabel = catalogStatus
    ? t(
        catalogStatus.source === "remote"
          ? "settings.catalogSourceRemote"
          : catalogStatus.source === "bundled"
            ? "settings.catalogSourceBundled"
            : "settings.catalogSourceEmpty",
      )
    : "";

  return (
    <div className="settings-stack model-config-page">
      <section className="settings-card-block">
        <div className="model-config-section-head">
          <div className="settings-card-heading-line">
            <h3 className="settings-card-heading">{t("settings.providers")}</h3>
            {providers.length > 0 ? (
              <span className="provider-section-count">{providers.length}</span>
            ) : null}
          </div>
          {providers.length > 0 ? (
            <CapabilityToolbar
              search={providerSearch}
              onSearchChange={setProviderSearch}
              searchPlaceholder={t("settings.searchProviders")}
            />
          ) : null}
          <div className="provider-section-head-actions">
            <ImportToggleButton
              open={importOpen}
              controls="model-config-import-panel"
              label={t("settings.importTitle")}
              onClick={() => setImportOpen((current) => !current)}
            />
            <Button
              variant="secondary"
              disabled={transferBusy !== null}
              onClick={() => void exportProviders()}
            >
              <span className="model-config-btn-inner">
                <IconDownload size={14} />
                <span>{t("settings.exportProviders")}</span>
              </span>
            </Button>
            <Button
              variant="secondary"
              disabled={transferBusy !== null}
              onClick={() => void importProviders()}
            >
              <span className="model-config-btn-inner">
                <IconFolderOpen size={14} />
                <span>{t("settings.importProviders")}</span>
              </span>
            </Button>
            <Button
              variant="primary"
              className="model-provider-add"
              onClick={() => setSetupFor("")}
            >
              <span className="model-config-btn-inner">
                <IconPlus size={14} />
                <span>{t("settings.addProvider")}</span>
              </span>
            </Button>
          </div>
        </div>

        <div
          id="model-config-import-panel"
          className="import-inline-workbench"
          hidden={!importOpen}
        >
          <ModelConfigImportPanel />
        </div>

        <div className="settings-panel model-provider-panel">
          {providers.length === 0 ? (
            <div className="model-provider-empty">
              <div className="model-provider-empty-icon" aria-hidden>
                <IconServer size={18} />
              </div>
              <div className="model-provider-empty-title">{t("settings.noProviders")}</div>
              <div className="model-provider-empty-desc">{t("settings.noProvidersDesc")}</div>
              <Button variant="primary" onClick={() => setSetupFor("")}>
                <span className="model-config-btn-inner">
                  <IconPlus size={14} />
                  <span>{t("settings.addProvider")}</span>
                </span>
              </Button>
            </div>
          ) : (
            <ServiceList
              providers={providers}
              defaultProviderId={settings.defaultProviderId}
              isReady={providerReady}
              search={providerSearch}
              accountFor={accountFor}
              busy={
                setupFor !== null ||
                editingAccountId !== null ||
                busyAccountId !== null ||
                savingAccount ||
                login !== null
              }
              isRowBusy={(id) => rowBusy.isBusy(id) || busyAccountId === id}
              isTesting={testingRows.isBusy}
              onEdit={(provider) =>
                serviceRowKind(provider) === "account"
                  ? setEditingAccountId(provider.id)
                  : setSetupFor(provider.id)
              }
              onMakeDefault={(provider) =>
                void setDefaultModel(
                  provider,
                  defaultModelOptions([provider], imageGenerationCandidates, providerModels)[0]?.modelId ?? "",
                )
              }
              onTest={(provider) => void testProvider(provider)}
              onCopy={(provider) => {
                setCopyDraft(
                  copyProviderConfiguration(
                    provider,
                    t("settings.copyProviderName", { name: provider.name }),
                  ),
                );
                setSetupFor("");
              }}
              onToggleEnabled={(provider) => void toggleEnabled(provider)}
              onRemove={(provider) =>
                void (serviceRowKind(provider) === "account"
                  ? removeAccount(provider)
                  : removeProvider(provider))
              }
              onSaveKey={saveProviderKey}
            />
          )}
        </div>
      </section>

      <div className="model-catalog-status">
        <span className="model-catalog-status-text">
          {catalogStatus
            ? t("settings.catalogStatusLine", {
                source: catalogSourceLabel,
                models: catalogStatus.modelCount,
                fetchedAt: catalogStatus.fetchedAt
                  ? new Date(catalogStatus.fetchedAt).toLocaleString(
                      i18n.resolvedLanguage ?? i18n.language,
                    )
                  : t("settings.catalogNeverFetched"),
              })
            : t("settings.catalogStatusUnknown")}
        </span>
        <Button
          variant="ghost"
          size="sm"
          disabled={refreshingCatalog}
          onClick={() => void refreshCatalog()}
        >
          <span className="model-config-btn-inner">
            <IconConfig size={13} />
            <span>
              {refreshingCatalog
                ? t("settings.refreshingModelCatalog")
                : t("settings.refreshModelCatalog")}
            </span>
          </span>
        </Button>
      </div>

      <section className="settings-card-block">
        <div className="model-config-section-head">
          <h3 className="settings-card-heading">{t("settings.defaultsTitle")}</h3>
        </div>
        <div className="settings-panel model-default-panel">
          <div className="settings-row model-default-row">
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("settings.defaultModel")}
              </div>
              {defaultProviderReady ? (
                <div className="settings-row-detail model-default-value">
                  <span className="model-default-provider">
                    {providerDisplayName(defaultProvider)}
                  </span>
                  <span className="model-default-sep" aria-hidden>
                    ·
                  </span>
                  <span className="model-default-model font-mono">
                    {displayedDefaultModelId(defaultProvider, settings.defaultModelId) ||
                      t("settings.noModel")}
                  </span>
                </div>
              ) : (
                <div className="settings-row-detail model-default-value">
                  {defaultProvider && settings.defaultModelId ? (
                    <>
                      <span className="model-default-provider">{providerDisplayName(defaultProvider)}</span>
                      <span className="model-default-sep" aria-hidden>·</span>
                      <span className="model-default-model font-mono" title={t("settings.noDefaultProvider")}>{settings.defaultModelId}</span>
                      <span className="model-default-empty">{t("settings.noDefaultProvider")}</span>
                    </>
                  ) : <span className="model-default-empty">{readyProviders.length === 0
                    ? t("settings.defaultModelNone") : t("settings.noDefaultProvider")}</span>}
                </div>
              )}
            </div>
            <AnchoredMenu
              className="model-default-anchor"
              open={pickingDefault}
              onClose={() => setPickingDefault(false)}
              menuClassName="model-default-menu"
              label={t("settings.changeDefaultModel")}
              align="end"
              trigger={(ref) => (
                <Button
                  ref={ref}
                  className="settings-text-action model-default-trigger"
                  variant="ghost"
                  disabled={readyProviders.length === 0}
                  onClick={() => {
                    setDefaultModelQuery("");
                    setPickingDefault((current) => !current);
                  }}
                  aria-haspopup="listbox"
                  aria-expanded={pickingDefault}
                >
                  {t("settings.changeDefaultModel")}
                  <IconChevronDown className="model-default-trigger-chevron" size={13} aria-hidden />
                </Button>
              )}
            >
              <div className="model-default-search">
                <IconSearch size={14} aria-hidden />
                <Input
                  value={defaultModelQuery}
                  onChange={(event) => setDefaultModelQuery(event.target.value)}
                  placeholder={t("settings.defaultModelSearch")}
                  aria-label={t("settings.defaultModelSearch")}
                  autoFocus
                />
              </div>
              <div className="model-default-results" role="presentation">
                {visibleDefaultModelOptions.length === 0 ? (
                  <div className="model-default-no-results">{t("settings.noModelMatches")}</div>
                ) : null}
                <ul className="model-default-list">
                  {visibleDefaultModelOptions.map(({ provider, modelId }, index) => {
                    const isCurrent =
                      provider.id === settings.defaultProviderId &&
                      modelWireIdsEqual(settings.defaultModelId ?? "", modelId);
                    const previous = visibleDefaultModelOptions[index - 1];
                    const startsGroup = !previous || previous.provider.id !== provider.id;
                    return (
                      <li key={`${provider.id}:${modelId}`}>
                        {startsGroup ? (
                          <div
                            className={cx(
                              "model-default-provider-group",
                              index > 0 && "has-divider",
                            )}
                          >
                            {providerDisplayName(provider)}
                          </div>
                        ) : null}
                        <button
                          type="button"
                          role="option"
                          aria-selected={isCurrent}
                          aria-label={`${providerDisplayName(provider)} · ${modelId}`}
                          className={cx("model-default-option", isCurrent && "is-current")}
                          disabled={rowBusy.isBusy(provider.id)}
                          onClick={() => void setDefaultModel(provider, modelId)}
                        >
                          <span className="model-default-option-check" aria-hidden>
                            {isCurrent ? <IconCheck size={12} /> : null}
                          </span>
                          <span className="model-default-option-model font-mono">{modelId}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </AnchoredMenu>
          </div>
          {defaultProviderReady && effectiveDefaultModelId &&
            thinkingLevelRow("defaultThinkingLevel", defaultProvider, effectiveDefaultModelId)}
          <div className="settings-row model-default-row">
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label" title={t("settings.compactionModelFollowHint")}>
                {t("settings.compactionModel")}
              </div>
              {!compactionPinned ? (
                <div className="settings-row-desc model-default-value">
                  <span className="model-default-provider">
                    {t("settings.compactionModelFollow")}
                  </span>
                </div>
              ) : compactionPinRunnable ? (
                <div className="settings-row-desc model-default-value">
                  <span className="model-default-provider">{compactionProviderLabel}</span>
                  <span className="model-default-sep" aria-hidden>
                    ·
                  </span>
                  <span className="model-default-model font-mono">{compactionModelId}</span>
                </div>
              ) : (
                <div className="settings-row-desc model-default-value">
                  <span className="model-default-empty">
                    {t("settings.compactionModelUnavailable", {
                      provider: compactionProviderLabel,
                      model: compactionModelId,
                    })}
                  </span>
                </div>
              )}
            </div>
            <AnchoredMenu
              className="model-default-anchor"
              open={pickingCompaction}
              onClose={() => setPickingCompaction(false)}
              menuClassName="model-default-menu"
              label={t("settings.changeCompactionModel")}
              align="end"
              trigger={(ref) => (
                <Button
                  ref={ref}
                  className="settings-text-action model-default-trigger"
                  variant="ghost"
                  // A stale pin must stay reachable even with nothing ready, so
                  // the row can be reset to follow instead of being stuck.
                  disabled={readyProviders.length === 0 && !compactionPinned}
                  onClick={() => {
                    setCompactionModelQuery("");
                    setPickingCompaction((current) => !current);
                  }}
                  aria-haspopup="listbox"
                  aria-expanded={pickingCompaction}
                >
                  {t("settings.changeCompactionModel")}
                  <IconChevronDown className="model-default-trigger-chevron" size={13} aria-hidden />
                </Button>
              )}
            >
              <div className="model-default-search">
                <IconSearch size={14} aria-hidden />
                <Input
                  value={compactionModelQuery}
                  onChange={(event) => setCompactionModelQuery(event.target.value)}
                  placeholder={t("settings.defaultModelSearch")}
                  aria-label={t("settings.defaultModelSearch")}
                  autoFocus
                />
              </div>
              <div className="model-default-results" role="presentation">
                {visibleCompactionModelRows.length === 0 ? (
                  <div className="model-default-no-results">{t("settings.noModelMatches")}</div>
                ) : null}
                <ul className="model-default-list">
                  {visibleCompactionModelRows.map((row, index) => {
                    if (row.kind === "follow") {
                      const isCurrent = !compactionPinned;
                      return (
                        <li key="follow">
                          <button
                            type="button"
                            role="option"
                            aria-selected={isCurrent}
                            aria-label={t("settings.compactionModelFollow")}
                            className={cx("model-default-option", isCurrent && "is-current")}
                            disabled={rowBusy.isBusy("compaction:follow")}
                            onClick={() => void setCompactionModel(null, "")}
                          >
                            <span className="model-default-option-check" aria-hidden>
                              {isCurrent ? <IconCheck size={12} /> : null}
                            </span>
                            <span className="model-default-option-model">
                              {t("settings.compactionModelFollow")}
                            </span>
                          </button>
                        </li>
                      );
                    }
                    const isCurrent =
                      compactionPinned &&
                      row.provider.id === settings.compactionProviderId &&
                      modelWireIdsEqual(compactionModelId, row.modelId);
                    const previous = visibleCompactionModelRows[index - 1];
                    const startsGroup =
                      !previous ||
                      previous.kind !== "model" ||
                      previous.provider.id !== row.provider.id;
                    return (
                      <li key={`${row.provider.id}:${row.modelId}`}>
                        {startsGroup ? (
                          <div
                            className={cx(
                              "model-default-provider-group",
                              index > 0 && "has-divider",
                            )}
                          >
                            {row.provider.name}
                          </div>
                        ) : null}
                        <button
                          type="button"
                          role="option"
                          aria-selected={isCurrent}
                          aria-label={`${row.provider.name} · ${row.modelId}`}
                          className={cx("model-default-option", isCurrent && "is-current")}
                          disabled={rowBusy.isBusy(row.provider.id)}
                          onClick={() => void setCompactionModel(row.provider, row.modelId)}
                        >
                          <span className="model-default-option-check" aria-hidden>
                            {isCurrent ? <IconCheck size={12} /> : null}
                          </span>
                          <span className="model-default-option-model font-mono">
                            {row.modelId}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </AnchoredMenu>
          </div>
          {compactionPinRunnable &&
            thinkingLevelRow("compactionThinkingLevel", compactionProvider, compactionModelId)}
        </div>
      </section>

      <FileHostingSettingsCard settings={settings} />

      <JevSettingsCard
        settings={settings}
        onConfigure={() => {
          setJevSetup(true);
          setSetupFor("");
        }}
        statusRevision={jevStatusRevision}
      />

      <section className="settings-card-block">
        <div className="settings-panel model-default-panel">
          <ImageGenerationModelRow
            settings={settings}
            providers={providers}
            busy={changingImageModel}
            onChange={setImageGenerationDefault}
          />
        </div>
      </section>

      {setupFor !== null ? (
        <ProviderSetupDialog
          key={setupFor}
          provider={editingProvider}
          pluginCatalogSetup={isPluginCatalogSetupForProvider(
            pluginCatalogSetup,
            editingProvider,
          )}
          pluginCatalogPluginName={pluginCatalogSetup?.pluginName}
          initialDraft={copyDraft}
          initialService={jevSetup ? JEV_SERVICE : undefined}
          onClose={() => {
            setSetupFor(null);
            setCopyDraft(null);
            setPluginCatalogSetup(null);
            setJevSetup(false);
          }}
          imageModelIds={editingProvider
            ? imageGenerationCandidates
                .filter((binding) => binding.providerId === editingProvider.id)
                .map((binding) => binding.modelId)
            : undefined}
          onSaved={afterSaved}
          onJevConfigured={() => {
            setSetupFor(null);
            setCopyDraft(null);
            setJevSetup(false);
            // The card is already mounted: tell it the key it read has changed.
            setJevStatusRevision((revision) => revision + 1);
          }}
          vendors={vendors}
          onPickSubscription={(vendor) => {
            setSetupFor(null);
            setCopyDraft(null);
            setPluginCatalogSetup(null);
            // Started here, not in the dialog: a click happens once, where
            // StrictMode would run a mount effect twice and open two browsers.
            startLogin(vendor);
          }}
          onPickPluginProvider={(providerId, pluginName) => {
            setPluginCatalogSetup({ providerId, pluginName });
            setCopyDraft(null);
            setJevSetup(false);
            setSetupFor(providerId);
          }}
        />
      ) : null}

      {editingAccount ? (
        <VendorAccountDialog
          provider={editingAccount}
          initialName={
            accountFor(editingAccount.id)?.account.accountLabel ||
            editingAccount.oauthAccountLabel ||
            editingAccount.name
          }
          saving={savingAccount}
          onClose={() => setEditingAccountId(null)}
          onSave={(form) => void saveEditingAccount(editingAccount, form)}
        />
      ) : null}

      {login ? (
        <OAuthLoginDialog
          vendor={login.vendor}
          session={login.session}
          onDone={finishLogin}
          onClose={closeLogin}
        />
      ) : null}
    </div>
  );
}
