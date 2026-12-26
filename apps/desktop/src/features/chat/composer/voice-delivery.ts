import { serializeInlineComposerFileReferences, type SessionSummary } from "@pi-desktop/shared";
import { materializeDraftSession, useAppStore } from "../../../stores/app-store";
import { draftFileReference, readComposerDraft, writeComposerDraft } from "../../../lib/composer-draft-cache";
import { sessionAllows } from "../../../lib/remote-session-safety";
import { stageVoiceChips } from "./hooks/useVoiceSubmission";
import { recordingTarget } from "./voice-model";

export function recentVoiceSession() {
  const { sessions, activeSessionId, navStack, navIndex } = useAppStore.getState();
  const current = sessions.find(s => s.id === activeSessionId);
  if (current) return current;
  for (let i = navIndex; i >= 0; i--) {
    const entry = navStack[i];
    if (entry?.page !== "chat" || !entry.sessionId) continue;
    const previous = sessions.find(s => s.id === entry.sessionId);
    if (previous) return previous;
  }
  return sessions.reduce<SessionSummary | undefined>((recent, session) => {
    if (session.scheduledRun || !session.messageCount) return recent;
    return !recent || (session.lastUserMessageAt ?? session.updatedAt) > (recent.lastUserMessageAt ?? recent.updatedAt) ? session : recent;
  }, undefined);
}

export function voiceDestination(id: string) {
  const session = useAppStore.getState().sessions.find(s => s.id === id);
  return session && session.source !== "pi-native" && session.source !== "remote" && sessionAllows(session, "canAttach") ? session : undefined;
}

/** 浮条只提交录音本身。拖放先切换会话，再合并最新草稿，不能走发送或排队分支。 */
export async function deliverVoice(file: File, images: File[], destination: string | undefined, insert: boolean, zh: boolean) {
  const unavailable = zh ? "目标会话不可用，请拖到其他会话" : "Chat unavailable. Drag to another chat.";
  if (!destination && !insert && !useAppStore.getState().activeSessionId) destination = await materializeDraftSession() ?? undefined;
  if (!destination) throw new Error(unavailable);
  const session = voiceDestination(destination);
  if (!session) throw new Error(unavailable);
  if (insert && useAppStore.getState().activeSessionId !== destination) await useAppStore.getState().selectSession(destination);
  const chips = await stageVoiceChips(file, images, destination, zh);
  const text = chips.map(chip => chip.token).join("");
  const fileReferences = chips.map(draftFileReference);
  const state = useAppStore.getState();
  const current = voiceDestination(destination);
  if (!current) throw new Error(unavailable);
  if (insert) {
    // 普通打字延迟写入缓存，非聚焦浮条也不会触发编辑器失焦。
    window.dispatchEvent(new Event("pi-desktop:snapshot-draft"));
    if (state.activeSessionId !== destination) throw new Error(unavailable);
    const draft = state.composerPrefill?.sessionId === destination ? state.composerPrefill : readComposerDraft(destination);
    const merged = { text: (draft?.text ?? "") + text, fileReferences: [...(draft?.fileReferences ?? []), ...fileReferences] };
    writeComposerDraft(destination, merged);
    useAppStore.setState({ composerPrefill: { ...merged, sessionId: destination } });
    window.dispatchEvent(new Event("pi-desktop:voice-inserted"));
    return;
  }
  const provider = state.providers.find(p => p.id === current.providerId);
  const model = provider?.models.find(m => m.id === current.modelId);
  if (!recordingTarget(provider, model, state.providers, state.settings?.audioEnhancement)) {
    throw new Error(zh ? "会话未启用音频输入，可拖到其他会话" : "Audio unavailable. Drag to another chat.");
  }
  const accepted = await state.sendPrompt(serializeInlineComposerFileReferences(text, fileReferences),
    { text, fileReferences }, destination, undefined, "voice-float");
  if (accepted) return;
  // 用户按停止时已有智能回填，不要再保留第二份待发送的录音。
  const prefill = useAppStore.getState().composerPrefill;
  const restored = prefill?.sessionId === destination ? prefill : readComposerDraft(destination);
  if (!restored?.fileReferences.some(ref => ref.token === chips[0].token)) {
    throw new Error(zh ? "未发送，可重试或拖到会话" : "Not sent. Retry or drag to a chat.");
  }
}
