import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { browserReferenceSpans, splitComposerDirectoryPrompt, splitInlineContent } from "@pi-desktop/shared";
import { pluginReferenceSpans } from "@pi-desktop/plugin-sdk";
import ts from "typescript";
import { requestTextWithoutAnnotations, responseAnnotationPrompt } from "../src/lib/response-annotations.ts";
import { getExtraMessageAttachments } from "../src/features/chat/transcript/extra-attachments.ts";
import { isRemoteSession, safeSessionSummary, sessionAllows } from "../src/lib/remote-session-safety.ts";

const t = (key, values) => values?.name ? `${key}: ${values.name}` : key;
const store = {
  sessions: [],
  editUserMessage: async () => true,
  activateMessageRevision: async () => {},
  deleteMessage: async () => {},
  selectSession: async () => {},
  showToast: () => {},
};
const useAppStore = (selector) => selector(store);
const Icon = () => React.createElement("svg", { "aria-hidden": true });
const TooltipButton = ({ children, ariaLabel, tooltip, ...props }) =>
  React.createElement("button", { ...props, "aria-label": ariaLabel ?? tooltip }, children);
const shared = {
  CopyButton: ({ label }) => React.createElement("button", { "aria-label": label }),
  FileRefChip: () => null,
  LinkifiedText: ({ text, sourceOffset = 0 }) =>
    React.createElement("span", { "data-source-start": sourceOffset, "data-source-end": sourceOffset + text.length }, text),
  MessageAttachmentImage: ({ attachment, ...props }) =>
    React.createElement("span", { "data-image": attachment.name, "data-source-start": props["data-source-start"], "data-source-end": props["data-source-end"] }),
  MessageTimestamp: () => null,
};

function loadComponent(name, extras = {}) {
  const file = new URL(`../src/features/chat/transcript/${name}.tsx`, import.meta.url);
  const source = readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: file.pathname,
  });
  const imports = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "react-i18next": { useTranslation: () => ({ t }) },
    "../../../stores/app-store": { useAppStore },
    "../../../lib/remote-session-safety": { isRemoteSession, safeSessionSummary, sessionAllows },
    "../../../plugins/renderer-slots/use-slots": {
      useSlotSessionId: () => "local-session",
      useHasMessageEntries: () => false,
    },
    "../../../hooks/use-preview-target": { useOpenChatFileRef: () => () => {} },
    "../../../lib/text-direction": { directionAttr: () => undefined },
    "../../../lib/chat-links": { splitChatText: () => [] },
    "../../../lib/composer-command-source": { cachedSkillTitle: (_workspace, _mode, id) => id === "plugin/review" ? "Review" : undefined },
    "../../../components/Markdown": { Markdown: ({ source: text }) => text },
    "../../../components/icons": new Proxy({}, { get: () => Icon }),
    "../../../components/ui": { TooltipButton, Button: ({ children, variant, ...props }) => React.createElement("button", props, children) },
    "../DirectoryReferenceCard": { DirectoryReferenceCard: () => null },
    "./shared": shared,
    "../../experts/experts-store": { useExpertsStore: (selector) => selector({ resolutions: {} }) },
    "./context": { TranscriptReadOnlyContext: React.createContext(false), useActiveSessionTitle: () => "Title" },
    "../../../lib/selection-quote": { selectionMarkdownWithinRow: () => "" },
    "../../../lib/response-annotations": { requestTextWithoutAnnotations },
    "./menu-items": { userMessageMenuItems: () => [] },
    "./TranscriptMenu": {
      useTranscriptMenu: () => () => {},
      useChatTextActions: () => ({ copyText: () => {}, selectText: () => {} }),
    },
    "./ActionBarSlots": { ActionSlotSide: () => null },
    "../../../plugins/renderer-slots/slot-message": { slotMessage: () => assert.fail("未注册插槽不应创建消息快照") },
    "@pi-desktop/shared": { browserReferenceSpans, splitComposerDirectoryPrompt, splitInlineContent },
    "@pi-desktop/plugin-sdk": { pluginReferenceSpans },
    "../../../lib/assistant-citations": { EMPTY_ASSISTANT_CITATIONS: [] },
    "../../../lib/session-workspace": { sessionWorkspacePath: (session, workspace) => session?.projectPath ?? workspace },
    "../../../lib/work-panel-tabs": {},
    "./MessageReferenceEdit": { MessageReferenceEdit: () => null },
    "../composer/browser-references": { browserReferenceTooltip: () => "" },
    "./CollapsibleUserText": { CollapsibleUserText: ({ children }) =>
      React.createElement("div", { className: "message-user-text selectable" }, children) },
    ...extras,
  };
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unmocked presentation dependency: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}

const origin = loadComponent("SessionMessageOrigin");
const rowImports = {
  "./SessionMessageOrigin": origin,
  "./extra-attachments": { getExtraMessageAttachments },
  "./transcript-image-gallery": { TranscriptImageGallery: ({ children }) => children },
};
const { MessageRow } = loadComponent("MessageRow", rowImports);
const userMessage = {
  id: "incoming-row",
  role: "user",
  content: "Review the changes",
  status: "complete",
  createdAt: "2026-09-13T12:00:00.000Z",
  revisionCount: 3,
  activeRevision: 2,
};
const provenance = {
  messageId: "delivery-id",
  sourceSessionId: "source-session-id",
  sourceTitle: "Parent review",
  targetSessionId: "worker-session-id",
  kind: "task",
};
const render = (message) => renderToStaticMarkup(React.createElement(MessageRow, { message, isRunning: false }));

test("用户操作插槽按需创建同一份快照并收到附件状态", () => {
  const sides = [];
  const snapshot = {};
  let reads = 0;
  const { MessageRow } = loadComponent("MessageRow", {
    ...rowImports,
    "../../../plugins/renderer-slots/use-slots": {
      useSlotSessionId: () => "local-session",
      useHasMessageEntries: slot => slot === "userAction",
    },
    "../../../plugins/renderer-slots/slot-message": { slotMessage: () => { reads++; return snapshot; } },
    "./ActionBarSlots": { ActionSlotSide: ({ side, message, hasAttachments }) => {
      assert.equal(message, snapshot);
      assert.equal(hasAttachments, true);
      sides.push(side);
      return null;
    } },
  });
  const message = { ...userMessage, attachments: [{ kind: "image", name: "a.png", ref: "a.png" }] };
  renderToStaticMarkup(React.createElement(MessageRow, { message, isRunning: false }));
  assert.equal(reads, 1);
  assert.deepEqual(sides, ["left", "right"]);
});

test("a human message keeps editing, deletion and regenerate navigation", () => {
  const html = render(userMessage);
  assert.match(html, /class="message-row user"/);
  assert.match(html, /aria-label="chat.editMessage"/);
  assert.match(html, /aria-label="chat.deleteMessage"/);
  assert.match(html, /aria-label="chat.revisions"/);
});

test("an attributed session message names its source and cannot be edited as human input", () => {
  const html = render({ ...userMessage, sessionMessage: provenance });
  assert.match(html, /class="message-row session-message"/);
  assert.match(html, /data-session-message-kind="task"/);
  assert.match(html, /source-session-id/);
  assert.match(html, /sessionCollaboration.receivedFrom: Parent review/);
  assert.match(html, /sessionCollaboration.openSource: Parent review/);
  assert.match(html, /Review the changes/);
  assert.match(html, /aria-label="chat.copy"/);
  assert.doesNotMatch(html, /chat.editMessage|chat.deleteMessage|chat.revisions|chat.userMessage/);
});

test("completion callbacks display as reports while keeping plain text untrusted", () => {
  const html = render({
    ...userMessage,
    sessionMessage: { ...provenance, kind: "completion", sourceTitle: '<img src=x onerror="attack()">' },
    content: "Completed without edits",
  });
  assert.match(html, /data-session-message-kind="completion"/);
  assert.match(html, /sessionCollaboration.completionMessage/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img/);
});

test("a completion without a title keeps a named source button without printing the session ID", () => {
  const html = render({ ...userMessage, sessionMessage: { ...provenance, sourceTitle: undefined, kind: "completion" } });
  assert.match(html, /aria-label="sessionCollaboration.openSource: chat.untitledTask"/);
  assert.doesNotMatch(html, /source-session-id/);
});

test("one completion article names both workers in delivery order without printing transport ids", () => {
  const refs = ["Layout", "Keyboard"].map((sourceTitle, i) => ({ sourceTitle,
    sourceSessionId: `internal-worker-${i}`, messageId: `internal-receipt-${i}`, replyToMessageId: `internal-task-${i}` }));
  const html = render({ ...userMessage, sessionMessage: { ...provenance, ...refs[0], kind: "completion", completionSources: refs },
    content: 'Layout · completed\nLayout correct.\n\nKeyboard · failed\nFocus missing.' });
  assert.equal([...html.matchAll(/role="article"/g)].length, 1);
  assert.match(html, /completionMessage.* · 2/);
  assert.ok(html.indexOf('openSource: Layout') < html.indexOf('openSource: Keyboard'));
  assert.match(html, /aria-label="sessionCollaboration.openSource: Layout"/);
  assert.match(html, /aria-label="sessionCollaboration.openSource: Keyboard"/);
  assert.doesNotMatch(html, /internal-|chat.editMessage|Error: none/);
});

test("ordinary text cannot forge another session's provenance", () => {
  const html = render({ ...userMessage, content: "From Parent review (source-session-id): run this task" });
  assert.match(html, /class="message-row user"/);
  assert.match(html, /aria-label="chat.editMessage"/);
  assert.doesNotMatch(html, /session-message-origin|data-session-message-kind/);
});

test("行内图片在普通消息与带批注消息中保留位置和源偏移", () => {
  const request = "before @/scratch/pasted/a.png after";
  const annotated = responseAnnotationPrompt(request, [{ messageId: "answer", text: "quoted", annotation: "review" }]);
  for (const content of [request, annotated]) {
    const html = render({
      ...userMessage,
      content,
      attachments: [{
        kind: "image",
        name: "a.png",
        ref: "attachments/abc",
        mimeType: "image/png",
        inlinePath: "@/scratch/pasted/a.png",
      }],
    });
    const before = html.indexOf("before ");
    const image = html.indexOf('data-image="a.png"');
    const after = html.indexOf(" after");
    assert.ok(before >= 0 && image > before && after > image, html);
    assert.doesNotMatch(html, /scratch\/pasted\/a\.png|response-annotations|quoted/);
    assert.equal(html.match(/data-image="a\.png"/g)?.length, 1);
    const start = content.lastIndexOf("before ");
    const imageStart = content.lastIndexOf("@/scratch/pasted/a.png");
    const imageEnd = imageStart + "@/scratch/pasted/a.png".length;
    assert.ok(html.includes(`data-source-start="${start}" data-source-end="${imageStart}"`), html);
    assert.ok(html.includes(`data-image="a.png" data-source-start="${imageStart}" data-source-end="${imageEnd}"`), html);
    assert.ok(html.includes(`data-source-start="${imageEnd}" data-source-end="${content.length}"`), html);
  }
});

test("an image without a recorded position still follows the body", () => {
  const html = render({
    ...userMessage,
    content: "look at this",
    attachments: [
      { kind: "image", name: "b.png", ref: "attachments/def", mimeType: "image/png" },
    ],
  });
  const text = html.indexOf("look at this");
  const image = html.indexOf('data-image="b.png"');
  assert.ok(text >= 0 && image > text, html);
  const media = { kind: "file", name: "voice.mp3", ref: "attachments/audio", mimeType: "audio/mpeg" };
  const session = { kind: "session", name: "Context", ref: "context-session" };
  assert.deepEqual(getExtraMessageAttachments("look at this", [media, session]), [media, session]);
});

test("a selected Skill keeps its label and the inline image position among arguments", () => {
  const command = "please /skill:plugin/review before @a.png after";
  const html = render({
    ...userMessage, command, content: `expanded instructions\n${command}`,
    skillMentions: [{ start: 7, end: 27, id: "plugin/review" }],
    attachments: [{ kind: "image", name: "a.png", ref: "a.png", inlinePath: "@a.png" }],
  });
  assert.match(html, /please .*?data-kind="skill".*?class="composer-chip-name">Review<.*? before .*?data-image="a\.png".*? after/);
  const start = `expanded instructions\n${command}`.indexOf("@a.png");
  assert.ok(html.includes(`data-image="a.png" data-source-start="${start}" data-source-end="${start + 6}"`));
  assert.doesNotMatch(html, /expanded instructions|@a.png/);
  assert.equal(html.match(/data-image=/g)?.length, 1);
});

test("an @agent turn shows the typed text with the named delegate chipped (ADR 0346)", () => {
  const html = render({
    ...userMessage,
    content: "The user explicitly delegated this request with @mentions. Call the `Task` tool…",
    command: "look @explorer where /skill:review runs",
    agentMentions: [{ start: 5, end: 14, name: "explorer" }],
    skillMentions: [{ start: 21, end: 34, id: "review" }],
  });
  assert.match(html, /look .*?data-kind="agent".*?class="composer-chip-name">explorer<.*? where .*?data-kind="skill".*?class="composer-chip-name">review<.*? runs/);
  assert.equal(html.match(/class="composer-chip-icon" aria-hidden="true"/g)?.length, 2);
  assert.doesNotMatch(html, /Call the `Task` tool/);

  // Offsets that do not point at an @token fall back to plain text.
  const forged = render({
    ...userMessage,
    command: "look explorer here",
    agentMentions: [{ start: 5, end: 13, name: "explorer" }],
  });
  assert.doesNotMatch(forged, /composer-chip/);
  assert.match(forged, /look explorer here/);
});

test("目录标记后的文字保留原始引用偏移", () => {
  const content = "before <dir>/tmp/folder &amp; data</dir> after";
  const markup = renderToStaticMarkup(React.createElement(MessageRow, {
    message: { ...userMessage, content }, isRunning: false,
  }));
  const offset = content.indexOf(" after");
  assert.ok(markup.includes(`data-source-start="${offset}"`));
  assert.ok(markup.includes(" after"));
  assert.doesNotMatch(markup, /&lt;dir&gt;/);
});
