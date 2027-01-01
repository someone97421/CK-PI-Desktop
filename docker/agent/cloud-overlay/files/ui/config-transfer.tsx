import { useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { IPC, type ConfigScope } from "@pi-desktop/shared";
import { Button } from "../../components/ui";
import { useBlockingOverlay } from "../blocking-overlay";
import { showFileDialog } from "./index";
import { postConfig } from "./transport";

type Mode = "replace" | "merge" | "skip" | null;
type Preview = { id: string; scopes: string[]; count: number; conflicts: string[]; removals: string[] };

function ImportPreview({ dialog, preview, finish }: {
  dialog: HTMLDialogElement;
  preview: Preview;
  finish: (mode: Mode) => void;
}) {
  useBlockingOverlay();
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const title = zh ? "导入配置预览" : "Preview configuration import";
  useLayoutEffect(() => {
    dialog.classList.add("cf-config");
    dialog.setAttribute("aria-label", title);
    if (!dialog.open) dialog.showModal();
  }, [dialog, title]);
  return <section className="cf-panel" onKeyDown={event => event.stopPropagation()}>
    <header className="cf-bar"><h2>{title}</h2></header>
    <div className="cf-config-summary">
      {preview.scopes.join(zh ? "、" : ", ")} · {preview.count} {zh ? "项" : "items"}
      {([
        [zh ? "冲突项" : "Conflicts", preview.conflicts],
        [zh ? "仅完整覆盖时移除" : "Removed only on full replacement", preview.removals],
      ] as const).map(([label, items]) => <div key={label}>
        <strong>{label} ({items.length})</strong>
        <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
      </div>)}
    </div>
    <footer className="cf-bar cf-actions">
      <Button variant="secondary" onClick={() => finish(null)}>{zh ? "取消" : "Cancel"}</Button>
      <Button variant="secondary" title={zh ? "移除文件中未包含的手动条目" : "Remove manual entries missing from the backup"}
        onClick={() => finish("replace")}>{zh ? "完整覆盖" : "Replace"}</Button>
      <Button variant="secondary" onClick={() => finish("skip")}>{zh ? "仅新增" : "Add new only"}</Button>
      <Button variant="primary" onClick={() => finish("merge")}>{zh ? "合并更新" : "Merge"}</Button>
    </footer>
  </section>;
}

async function importConfig(providersOnly: boolean) {
  const file = await new Promise<File | undefined>(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = () => resolve(input.files?.[0]);
    input.oncancel = () => resolve(undefined);
    input.showPicker();
  });
  if (!file) return { canceled: true };
  const preview: Preview = await (await postConfig("preview", file, providersOnly)).json();
  const mode = await showFileDialog<Mode>(null, (dialog, finish) =>
    <ImportPreview dialog={dialog} preview={preview} finish={finish} />);
  const response = await postConfig("apply", JSON.stringify({ id: preview.id, mode }));
  return response.json();
}

async function exportConfig(scopes?: ConfigScope[]) {
  const response = await postConfig("export", JSON.stringify({ scopes }), !scopes);
  const link = document.createElement("a");
  const prefix = scopes ? "this-is-a-agent-config" : "provider-config";
  link.download = `${prefix}-${new Date().toISOString().slice(0, 10)}.json`;
  link.href = URL.createObjectURL(await response.blob());
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  return scopes ? { applied: scopes.length, skipped: 0, failed: 0, warnings: [] } : {
    ok: true, count: Number(response.headers.get("X-Provider-Count")),
    withCredentials: Number(response.headers.get("X-Credential-Count")),
  };
}

// 仅拦截需要本机文件的四个操作；普通 IPC 不传配置正文。
export function invokeConfigTransfer(channel: string, args: unknown[]) {
  switch (channel) {
    case IPC.invoke.settingsImportConfig: return importConfig(false);
    case IPC.invoke.providersImportConfig: return importConfig(true);
    case IPC.invoke.settingsExportConfig: return exportConfig(args[0] as ConfigScope[]);
    case IPC.invoke.providersExportConfig: return exportConfig();
  }
}
