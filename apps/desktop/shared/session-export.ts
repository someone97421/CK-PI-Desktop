import type { ContextCompactionMark, UiMessage } from "@pi-desktop/shared";

export const exportFormats = { md: "Markdown", pdf: "PDF", json: "JSON" } as const;
export type ExportFormat = keyof typeof exportFormats;
export type SessionExportFile = { title: string; format: ExportFormat; content: string };
export type SessionExportHistory = {
  messages: UiMessage[];
  pending: UiMessage[];
  compactions: ContextCompactionMark[];
};
