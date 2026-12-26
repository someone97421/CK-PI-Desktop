import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { serializeInlineComposerFileReferences, type ComposerPastedFile } from "@pi-desktop/shared";
import { stageComposerFiles } from "../../../../lib/composer-file-import";
import { MAX_FILES } from "../../../../../electron/shared/composer-file-transfer";
import { materializeDraftSession, useAppStore } from "../../../../stores/app-store";
import { draftFileReference, readComposerDraft, writeComposerDraft } from "../../../../lib/composer-draft-cache";
import { createFileReference, editorSelectionRange, nextChipToken } from "../editor";
import type { ComposerDraftController } from "./useComposerDraft";

// 指引页临时路径归目标会话所有；更换投递目标不能复用另一会话的路径。
const uploaded = new WeakMap<File, { owner?: string; file: ComposerPastedFile }>();

export async function stageVoiceChips(file: File, images: File[], sessionId: string | undefined, zh: boolean,
  assertCurrent?: () => void) {
  const media = [file, ...images];
  const missing = media.filter(item => !uploaded.has(item) || uploaded.get(item)?.owner !== sessionId);
  const draftId = sessionId ? undefined : useAppStore.getState().draftSessionId ?? crypto.randomUUID();
  for (let i = 0; i < missing.length; i += MAX_FILES) {
    const batch = missing.slice(i, i + MAX_FILES);
    const { files } = await stageComposerFiles(batch, sessionId, draftId, true, "recording");
    assertCurrent?.();
    batch.forEach((item, index) => {
      const imported = files[index];
      if (!imported || imported.mimeType !== item.type || imported.name !== item.name) {
        throw new Error(zh ? "录音或指引图片导入失败" : "Failed to import voice or pointer images");
      }
      uploaded.set(item, { owner: sessionId, file: imported });
    });
  }
  const group = images.length ? crypto.randomUUID().replaceAll("-", "") : undefined;
  return media.map(item => {
    const attachment = uploaded.get(item)!.file;
    const name = group ? attachment.name.replace(/\.[^.]+$/, `-${group}$&`) : attachment.name;
    return createFileReference(attachment.path, name, sessionId ?? "", { ...attachment, token: nextChipToken() });
  });
}

export function useVoiceSubmission(draft: ComposerDraftController, enabled: boolean, modelKey: string,
  uploadsRecording: boolean, submitting: Set<string>) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const sessionId = useAppStore(s => s.activeSessionId);
  const project = useAppStore(s => s.activeProjectPath);
  const key = draft.draftKey;
  const scope = JSON.stringify([key, project]);
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current++; }, [scope, modelKey, enabled]);

  async function onConfirm(file: File, action: "insert" | "send", images: File[]) {
    const epoch = generation.current;
    const revision = draft.draftRevision(key);
    const assertCurrent = () => {
      if (!enabled || generation.current !== epoch || useAppStore.getState().activeSessionId !== sessionId ||
          draft.draftRevision(key) !== revision) {
        throw new Error(zh ? "会话、模型或草稿已变更，请重新确认" : "Session, model or draft changed. Please confirm again.");
      }
    };
    assertCurrent();
    if (submitting.has(key)) throw new Error(zh ? "正在发送" : "Already sending");
    const raw = draft.readLiveDraft();
    const caret = draft.ref.current ? editorSelectionRange(draft.ref.current).start : raw.length;
    submitting.add(key);
    try {
      const chips = await stageVoiceChips(file, images, sessionId, zh, assertCurrent);
      assertCurrent();
      const [attachment] = chips;
      const tokens = chips.map(chip => chip.token).join("");
      const text = raw.slice(0, caret) + tokens + raw.slice(caret);
      if (action === "insert") {
        draft.applyEditorDraft(text, [...draft.activeFileReferences, ...chips], caret + tokens.length);
        return;
      }
      // 清理和失败恢复按原草稿比对；发送快照则保留语音 chip 在正文中的位置。
      const snapshot = draft.draftSnapshot(raw);
      const outgoing = { text: text.trim(), fileReferences: [...snapshot.fileReferences, ...chips.map(chip => draftFileReference(chip))] };
      const content = serializeInlineComposerFileReferences(text, outgoing.fileReferences);
      // 首页内容会被迁移到新会话，先清掉已确认的快照，避免成功后又出现。
      draft.clearDraftForKey(key, revision, snapshot);
      let owner = sessionId ?? null;
      try {
        owner ??= await materializeDraftSession();
        if (!owner || useAppStore.getState().activeSessionId !== owner) throw new Error(zh ? "会话已切换" : "Session changed");
        const accepted = await useAppStore.getState().sendPrompt(content, outgoing, owner);
        if (accepted) return;
        // 停止已将完整附件回填，不能再保留第二份预览。
        const prefill = useAppStore.getState().composerPrefill;
        if ((prefill?.sessionId === owner && prefill.fileReferences.some(item => item.path === attachment.path)) ||
            draft.fileReferencesRef.current.some(item => item.sessionId === owner && item.path === attachment.path)) return;
        throw new Error(zh ? "发送未成功，录音已保留" : "Send failed. Recording kept.");
      } catch (reason) {
        // 首条消息回显会卸载首页输入框，此时录音只能跟随完整草稿恢复。
        if (owner && (!sessionId || !draft.ref.current || useAppStore.getState().activeSessionId !== owner)) {
          const state = useAppStore.getState();
          const current = readComposerDraft(owner);
          // 新输入框可能已经消费了停止回填，旧输入框的引用看不到它。
          if (current?.fileReferences.some(item => item.path === attachment.path)) return;
          const restored = current ? {
            text: [outgoing.text, current.text].filter(Boolean).join("\n"),
            fileReferences: [...outgoing.fileReferences, ...current.fileReferences],
          } : outgoing;
          if (state.activeSessionId === owner) useAppStore.setState({ composerPrefill: { ...restored, sessionId: owner } });
          else writeComposerDraft(owner, restored);
          state.showToast(reason instanceof Error ? reason.message : String(reason), { variant: "error" });
        } else draft.restoreDraftForKey(key, snapshot);
        throw reason;
      }
    } finally {
      submitting.delete(key);
    }
  }
  return { scope, enabled, modelKey, uploadsRecording, editor: draft.ref, onConfirm };
}
