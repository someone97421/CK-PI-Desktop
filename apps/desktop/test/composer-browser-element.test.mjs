import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { IPC, browserElementFileName, parseBrowserElementAttachment } from "@pi-desktop/shared";

// #2393: a Browser element the user adds from the work panel lands in the
// Composer of its session as an HTML file card at the caret.

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const hookSource = read("../src/features/chat/composer/hooks/useComposerAttachments.ts");
const listenerSource = read("../src/features/chat/composer/browser-element-attachment.ts");

function extract(source, name) {
  const tree = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true);
  let result;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(tree).replace(/^export\s+/, "");
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) result = node.initializer?.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(result, name);
  return result;
}

const run = (code, environment) =>
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, environment);

const TOKEN = "\uE007";
const markup = "<!-- Picked element\nURL: http://localhost:5173/\nSelector: ul -->\n<ul><li>One</li></ul>\n";

function composer({ sessionId = "s1", text = "Fix this: ", inputBlocked = false, pasteFails = false, noFile = false, pause } = {}) {
  const editor = { textContent: text, focused: 0, focus() { this.focused += 1; } };
  const state = {
    activeSessionId: sessionId,
    activeProjectPath: "/synthetic/project",
    toasts: [],
    showToast(message, options) { state.toasts.push({ message, variant: options?.variant }); },
  };
  const pastes = [], drafts = [], applied = [], pasting = [];
  const subscribers = new Set();
  const controller = new AbortController();
  const switchSession = (session) => {
    state.activeSessionId = session;
    for (const subscriber of subscribers) subscriber(state);
  };
  const environment = {
    module: { exports: {} }, TextEncoder, TextDecoder, browserElementFileName,
    Date: class extends Date { constructor() { super(2026, 11, 1, 18, 36, 20); } },
    draft: {
      ref: { current: editor },
      applyEditorDraft: (value, references, caret) => {
        editor.textContent = value;
        applied.push({ value, references, caret });
      },
    },
    useAppStore: {
      getState: () => state,
      subscribe: (subscriber) => { subscribers.add(subscriber); return () => subscribers.delete(subscriber); },
    },
    activeSessionId: sessionId,
    draftKey: sessionId,
    isInputBlocked: inputBlocked,
    pluginDropTarget: { current: { activeSessionId: sessionId, draftKey: sessionId, isInputBlocked: inputBlocked, attachmentInputBlocked: inputBlocked } },
    t: (key) => ({ "chat.browserElementFileLabel": "界面选择" })[key] ?? key,
    setPasting: (value) => pasting.push(value),
    api: {
      pasteFiles: async (session, files) => {
        pastes.push({ session, files });
        if (pause) await pause;
        if (pasteFails) throw new Error("scratch is read-only");
        if (noFile) return { files: [] };
        const [file] = files;
        return { files: [{ path: `/scratch/${session}/pasted/pasted-uuid-${file.name}`, name: file.name, kind: "file", mimeType: file.mimeType, size: file.data.byteLength }] };
      },
    },
    editorSelectionRange: () => ({ start: editor.textContent.length, end: editor.textContent.length }),
    readEditorValue: (target) => target.textContent,
    nextChipToken: () => TOKEN,
    snapshotReferences: () => [{ path: "/synthetic/project/README.md", name: "README.md", token: "\uE001" }],
    createFileReference: (path, name, owner, metadata) => ({ ...metadata, path, name, owner }),
    draftFileReference: (reference) => ({ path: reference.path, token: reference.token }),
    writeComposerDraft: (key, snapshot, project) => drafts.push({ key, snapshot, project }),
    showErrorToast: (error) => state.toasts.push({ message: error.message, variant: "error" }),
  };
  run(`module.exports = ${extract(hookSource, "attachBrowserElement")}`, environment);
  const attach = (request) => environment.module.exports({ expiresAt: Date.now() + 10_000, ...request }, controller.signal);
  return { attach, controller, switchSession, subscribers, editor, state, pastes, drafts, applied, pasting, environment };
}

test("an added element becomes an HTML file card at the caret", async () => {
  const c = composer();
  assert.equal(await c.attach({ sessionId: "s1", markup }), "added");

  assert.equal(c.pastes.length, 1);
  const [{ session, files: [file] }] = c.pastes;
  assert.equal(session, "s1");
  assert.equal(file.name, "2026-12-01_18-36-20_界面选择.html");
  assert.equal(file.mimeType, "text/html");
  assert.equal(new TextDecoder().decode(file.data), markup, "the file holds exactly the relayed markup");

  assert.equal(c.editor.textContent, `Fix this: ${TOKEN}`);
  const [{ references, caret }] = c.applied;
  assert.equal(caret, c.editor.textContent.length, "the caret lands after the card, ready for the request");
  assert.deepEqual(Array.from(references, (item) => item.token), ["\uE001", TOKEN], "existing cards are kept");
  assert.equal(references[1].path, "/scratch/s1/pasted/pasted-uuid-2026-12-01_18-36-20_界面选择.html");
  assert.equal(references[1].owner, "s1");
  assert.equal(c.drafts.length, 1, "the draft cache records the card");
  assert.equal(c.drafts[0].snapshot.text, c.editor.textContent);
  assert.equal(c.editor.focused, 1);
  assert.deepEqual(c.pasting, [true, false]);
  assert.equal(c.subscribers.size, 0);
  assert.deepEqual(c.state.toasts, []);
});

test("an unavailable composer reports that it did not insert", async () => {
  const other = composer({ sessionId: "s2" });
  assert.equal(await other.attach({ sessionId: "s1", markup }), "unavailable");
  assert.deepEqual(other.pastes, []);
  assert.deepEqual(other.state.toasts, [], "the composer of the target session handles it");

  const busy = composer({ inputBlocked: true });
  assert.equal(await busy.attach({ sessionId: "s1", markup }), "unavailable");
  assert.deepEqual(busy.pastes, []);
  assert.deepEqual(busy.state.toasts, [{ message: "chat.browserElementUnavailable", variant: "error" }]);

  const missingEditor = composer();
  missingEditor.environment.draft.ref.current = null;
  assert.equal(await missingEditor.attach({ sessionId: "s1", markup }), "unavailable");
  assert.deepEqual(missingEditor.pastes, []);
});

test("switching away and back while storing cancels the old insertion", async () => {
  let release;
  const c = composer({ pause: new Promise((resolve) => { release = resolve; }) });
  const pending = c.attach({ sessionId: "s1", markup });
  c.switchSession("s2");
  c.switchSession("s1");
  release();
  assert.equal(await pending, "cancelled");
  assert.deepEqual(c.applied, []);
  assert.deepEqual(c.drafts, []);
  assert.deepEqual(c.pasting, [true, false]);
  assert.equal(c.subscribers.size, 0);
});

test("the paste operation does not block itself but a newly disabled editor does", async () => {
  for (const blocked of [false, true]) {
    let release;
    const c = composer({ pause: new Promise((resolve) => { release = resolve; }) });
    const pending = c.attach({ sessionId: "s1", markup });
    const target = c.environment.pluginDropTarget.current;
    target.isInputBlocked = true; // React re-rendered with this request's pasting flag.
    target.attachmentInputBlocked = blocked;
    assert.deepEqual(c.drafts, [], "there is no attachment before storage finishes");
    release();
    assert.equal(await pending, blocked ? "unavailable" : "added");
    assert.equal(c.applied.length, blocked ? 0 : 1);
  }
});

test("cancellation clears the pending paste state and late storage never inserts", async () => {
  let release;
  const c = composer({ pause: new Promise((resolve) => { release = resolve; }) });
  const pending = c.attach({ sessionId: "s1", markup });
  c.controller.abort();
  assert.equal(c.subscribers.size, 0);
  assert.deepEqual(c.pasting, [true, false]);
  release();
  assert.equal(await pending, "cancelled");
  assert.deepEqual(c.applied, []);
  assert.deepEqual(c.pasting, [true, false], "late cleanup cannot reset another paste");

  const expired = composer();
  assert.equal(await expired.attach({ sessionId: "s1", markup, expiresAt: Date.now() }), "cancelled");
  assert.deepEqual(expired.pastes, []);
});

test("failed storage or an empty file result reports failure instead of success", async () => {
  const failed = composer({ pasteFails: true });
  assert.equal(await failed.attach({ sessionId: "s1", markup }), "failed");
  assert.deepEqual(failed.state.toasts, [{ message: "scratch is read-only", variant: "error" }]);
  assert.equal(failed.editor.textContent, "Fix this: ");
  assert.deepEqual(failed.drafts, []);

  const noFile = composer({ noFile: true });
  assert.equal(await noFile.attach({ sessionId: "s1", markup }), "failed");
  assert.deepEqual(noFile.drafts, []);
});

test("the IPC listener only answers its request, ignores revoked work, and cleans up on unmount", async () => {
  const listeners = new Map();
  const answers = [];
  const environment = {
    module: { exports: {} }, IPC, parseBrowserElementAttachment, AbortController,
    window: { piDesktop: {
      on: (channel, listener) => { listeners.set(channel, listener); return () => listeners.delete(channel); },
      invoke: async (...answer) => { answers.push(answer); },
    } },
  };
  run(`${extract(listenerSource, "onComposerBrowserElement")}\nmodule.exports = onComposerBrowserElement;`, environment);
  const received = [];
  const off = environment.module.exports((request, signal) => new Promise(resolve => received.push({ request, signal, resolve })));
  const relay = listeners.get(IPC.event.composerBrowserElement);
  const request = { kind: "attach", sessionId: "s1", markup, expiresAt: Date.now() + 10_000 };
  relay({ ...request, requestId: "malformed", sessionId: "../s1" });
  assert.equal(received.length, 0);
  assert.deepEqual(answers, [[IPC.invoke.composerBrowserElementResult, "malformed", "failed"]]);

  relay({ ...request, requestId: "a" });
  relay({ kind: "cancel", requestId: "b" });
  assert.equal(received[0].signal.aborted, false);
  relay({ kind: "cancel", requestId: "a" });
  assert.equal(received[0].signal.aborted, true);
  received[0].resolve("added");

  relay({ ...request, requestId: "b" });
  received[1].resolve("added");
  await new Promise(setImmediate);
  assert.deepEqual(answers.slice(1), [
    [IPC.invoke.composerBrowserElementResult, "a", "cancelled"],
    [IPC.invoke.composerBrowserElementResult, "b", "added"],
  ]);

  relay({ ...request, requestId: "c" });
  off();
  assert.equal(received[2].signal.aborted, true);
  assert.deepEqual(answers.at(-1), [IPC.invoke.composerBrowserElementResult, "c", "unavailable"]);
  assert.equal(listeners.size, 0);
});
