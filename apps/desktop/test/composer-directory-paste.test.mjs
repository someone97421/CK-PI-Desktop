import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { FILE_LINES_CLIPBOARD_TYPE } from "@pi-desktop/shared";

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

function harness(native, {
  files = [], text = "", items = [], paused, sourceSessionId = "source", temporaryDraftId = null,
  attachmentsAllowed = true, insertSucceeds = true, references = [], selection = { start: 7, end: 7 },
  largePasteAsFile = true, types = ["Files"],
} = {}) {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const editor = read("../src/features/chat/composer/editor.ts");
  const hook = read("../src/features/chat/composer/hooks/useComposerAttachments.ts");
  const transfer = read("../electron/shared/composer-file-transfer.ts");
  const staging = read("../src/lib/composer-file-import.ts");
  const drafts = [], errors = [], writes = [], imported = [], transfers = [], created = [];
  const nativeReads = [], textInsertions = [];
  let revision = 0;
  let activeSessionId = sourceSessionId;
  let workspacePath = temporaryDraftId ? "" : "/synthetic/project";
  let draftSessionId = temporaryDraftId;
  const element = { textContent: "before after" };
  const context = {
    inputBlocked: false, attachmentsAllowed, activeSessionId, fileReferencesRef: { current: references },
    draftKey: sourceSessionId ?? "home", largePasteThreshold: 1000, largePasteAsFile,
    ref: { current: element }, valueRef: { current: element.textContent },
    previousWorkspacePathRef: { current: "/synthetic/project" },
    snapshotReferences: () => [], invalidateComposerTransforms() {},
    applyEditorDraft: (text, references) => drafts.push({ text, references }),
    showToast(message, options) { if (options?.variant === "error") errors.push(message); },
    t: key => key,
  };
  let sequence = 0;
  const environment = {
    copied: { current: null },
    module: { exports: {} }, Array, TextEncoder, crypto, FILE_LINES_CLIPBOARD_TYPE,
    context: () => context, ...context, draft: context, isInputBlocked: false,
    setPasting() {}, readEditorValue: editor => editor.textContent,
    editorSelectionRange: () => selection,
    pasteSessionLinks: () => false, parseSessionLinks: () => [],
    showErrorToast: error => errors.push(error.message),
    api: {
      getDroppedFilePath: () => null,
      readClipboardDirectories: async promisesOnly => { nativeReads.push(promisesOnly); if (paused) await paused; return native; },
      recordClipboardPaste: async () => {},
      importFiles: async (session, token, draftId, reference) => {
        imported.push({ session, token, ...(draftId ? { draftId } : {}) });
        assert.equal(reference, true);
        return { files: [{ path: "/synthetic/original/notes.txt", name: "notes.txt", kind: "file", size: 67108865, localReference: "selection-id" }] };
      },
      pasteFiles: async (_session, payload) => {
        transfers.push(payload);
        return { files: payload.map(file => ({ path: "/synthetic/scratch/" + file.name, name: file.name, kind: "file", mimeType: file.mimeType })) };
      },
    },
    nextChipToken: () => String.fromCodePoint(0xe001 + sequence++),
    createFileReference: (path, name, sessionId, metadata) => ({ path, name, sessionId, ...metadata }),
    draftFileReference: reference => reference,
    writeComposerDraft: (key, snapshot) => writes.push({ key, snapshot }),
    readComposerDraftRevision: () => revision,
    readComposerDraft: () => undefined,
    document: { execCommand: (_command, _showUi, text) => { textInsertions.push(text); return true; } },
    insertClipboardText: (_editor, text) => { textInsertions.push(text); return insertSucceeds; },
    deleteComposerDraft() {}, HOME_DRAFT_KEY: "home",
    useAppStore: { getState: () => ({ activeSessionId, draftSessionId, workspace: { path: workspacePath }, sessions: [{ id: "source" }, { id: "created" }] }) },
    resolveAttachmentOwner: async (owner) => {
      if (owner) return { sessionId: owner, draftId: undefined };
      if (!workspacePath) return { sessionId: undefined, draftId: draftSessionId };
      created.push(workspacePath); activeSessionId = "created"; return { sessionId: "created", draftId: undefined };
    },
  };
  const code = ["clipboardFiles", "preferClipboardText", "normalizeClipboardLineEndings"]
    .map(name => extract(editor, name)).concat([
      transfer.replaceAll("export ", ""),
      extract(staging, "stageComposerFiles"),
      extract(hook, "supportsLocalReference"),
      "const pasteClipboardText = " + extract(hook, "pasteClipboardText") + ";",
      "module.exports = " + extract(hook, "pasteClipboardFiles"),
    ]).join("\n");
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, environment);
  return {
    drafts, errors, writes, imported, transfers, created, nativeReads, textInsertions,
    edit(text) { element.textContent = text; revision++; },
    switchSession() { activeSessionId = "other"; },
    switchProject() { workspacePath = "/synthetic/other-project"; },
    switchDraft() { draftSessionId = "other-draft"; },
    paste: () => environment.module.exports({
      currentTarget: element,
      preventDefault() {},
      clipboardData: { files, items, types, getData: (type) => type === "text/plain" ? text : "" },
    }),
  };
}

test("混合剪贴板回退到正文时，不写入已切换的项目或临时草稿", async () => {
  for (const temporaryDraftId of [null, "first-draft"]) {
    const gate = Promise.withResolvers();
    const run = harness(null, {
      sourceSessionId: null, temporaryDraftId, paused: gate.promise,
      text: "原草稿内容", types: ["Files", "text/plain"],
    });
    const pending = run.paste();
    assert.equal(run.nativeReads.length, 1);
    if (temporaryDraftId) run.switchDraft();
    else run.switchProject();
    gate.resolve();
    await pending;
    assert.deepEqual(run.textInsertions, []);
    assert.deepEqual(run.drafts, []);
    assert.deepEqual(run.errors, []);
  }
});

const folder = { kind: "directory", path: "/synthetic/copied folder", name: "copied folder" };
test("plain-text paste fallback keeps existing references except a chip replaced by the selection", async () => {
  const kept = { token: "\ue001", sessionId: "source" };
  const replaced = { token: "\ue002", sessionId: "source" };
  const directory = { ...folder, sessionId: "source" };
  const run = harness(null, {
    attachmentsAllowed: false, insertSucceeds: false, text: "two\r\nlines",
    references: [kept, replaced, directory], selection: { start: 2, end: 3 },
  });
  run.edit("\ue001 \ue002");
  await run.paste();
  assert.equal(run.drafts[0].text, "\ue001 two\nlines");
  assert.deepEqual(Array.from(run.drafts[0].references), [kept, directory]);
  assert.deepEqual(run.nativeReads, []);
});

test("paste uses native directory paths even when Chromium exposes no File", async () => {
  const run = harness({ items: [folder], token: null });
  await run.paste();
  assert.equal(run.drafts.length, 1);
  assert.equal(run.drafts[0].references[0].kind, "directory");
  assert.equal(run.drafts[0].references[0].path, folder.path);
  assert.equal(run.drafts[0].text, "before \ue001after");
  assert.equal(run.drafts[0].references[0].token, "\ue001");
  assert.equal(run.imported.length, 0);
  assert.equal(run.transfers.length, 0);
  assert.deepEqual(run.errors, []);
});

test("mixed native folders and files preserve their order and use the existing import token", async () => {
  const run = harness({ items: [folder, { kind: "file", name: "notes.txt" }], token: "native-selection" });
  await run.paste();
  assert.equal(run.drafts.length, 1);
  assert.deepEqual(Array.from(run.drafts[0].references, reference => reference.kind), ["directory", "file"]);
  assert.equal(run.drafts[0].text, "before \ue001\ue002after");
  assert.deepEqual(run.imported, [{ session: "source", token: "native-selection" }]);
});

test("pending directory paste stays with its captured session", async () => {
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  const run = harness({ items: [folder], token: null }, { paused });
  const pending = run.paste();
  run.switchSession();
  resume();
  await pending;
  assert.equal(run.drafts.length, 0);
  assert.equal(run.writes[0].key, "source");
  assert.equal(run.writes[0].snapshot.fileReferences[0].path, folder.path);
});

test("directory paste preserves edits made while native metadata is pending", async () => {
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  const run = harness({ items: [folder], token: null }, { paused });
  const pending = run.paste();
  run.edit("newer edits remain");
  resume();
  await pending;
  assert.equal(run.drafts[0].text, "newer e\ue001dits remain");
});

test("native directory paste never reads browser directory bytes", async () => {
  const directory = new File([], "copied folder", { type: "application/x-directory" });
  directory.arrayBuffer = () => assert.fail("directory bytes were read");
  const run = harness({ items: [folder], token: null }, { files: [directory] });
  await run.paste();
  assert.equal(run.drafts[0].references[0].kind, "directory");
  assert.equal(run.transfers.length, 0);
});

test("ordinary native files keep their existing byte attachment flow", async () => {
  const run = harness(null, { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] });
  await run.paste();
  assert.equal(run.drafts[0].references[0].kind, "file");
  assert.equal(run.transfers.length, 1);
  assert.equal(new TextDecoder().decode(run.transfers[0][0].data), "notes");
});

test("native large-file paste keeps original path and size without reading browser bytes", async () => {
  const file = new File([], "notes.txt", { type: "text/plain" });
  file.arrayBuffer = () => assert.fail("disk file contents must not cross IPC");
  const run = harness({ items: [{ kind: "file", name: "notes.txt" }], token: "selection" }, { files: [file] });
  await run.paste();
  assert.equal(run.drafts[0].references[0].path, "/synthetic/original/notes.txt");
  assert.equal(run.drafts[0].references[0].size, 67108865);
  assert.equal(run.drafts[0].references[0].localReference, "selection-id");
  assert.equal(run.writes[0].snapshot.fileReferences[0].size, 67108865);
  assert.deepEqual(run.transfers, []);
});

for (const navigate of ["switchSession", "switchProject"]) {
  test(`pending home folder paste cannot materialize in a destination after ${navigate}`, async () => {
    let resume;
    const paused = new Promise(resolve => { resume = resolve; });
    const run = harness({ items: [folder], token: null }, { paused, sourceSessionId: null });
    const pending = run.paste();
    run[navigate]();
    resume();
    await pending;
    assert.deepEqual(run.created, []);
    assert.deepEqual(run.writes, []);
    assert.deepEqual(run.drafts, []);
  });
}

test("home folder-only paste stays a draft reference until the first send", async () => {
  const run = harness({ items: [folder], token: null }, { sourceSessionId: null });
  await run.paste();
  assert.deepEqual(run.created, []);
  assert.equal(run.writes[0].key, "home");
  assert.equal(run.drafts[0].references[0].sessionId, "");
});

test("home paste with copied files materializes only its original unchanged workspace", async () => {
  const run = harness({ items: [folder, { kind: "file", name: "notes.txt" }], token: "native-selection" }, { sourceSessionId: null });
  await run.paste();
  assert.deepEqual(run.created, ["/synthetic/project"]);
  assert.deepEqual(run.imported, [{ session: "created", token: "native-selection" }]);
  assert.equal(run.drafts[0].references[1].sessionId, "created");
});

test("temporary draft paste imports into the draft scratch without creating a session", async () => {
  const run = harness({ items: [folder, { kind: "file", name: "notes.txt" }], token: "native-selection" },
    { sourceSessionId: null, temporaryDraftId: "draft-1" });
  await run.paste();
  assert.deepEqual(run.created, []);
  assert.deepEqual(run.imported, [{ session: undefined, token: "native-selection", draftId: "draft-1" }]);
  assert.equal(run.drafts.length, 1);
});

test("pending temporary draft paste is dropped after switching drafts", async () => {
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  const run = harness({ items: [folder], token: null }, { paused, sourceSessionId: null, temporaryDraftId: "draft-1" });
  const pending = run.paste();
  run.switchDraft();
  resume();
  await pending;
  assert.deepEqual(run.writes, []);
  assert.deepEqual(run.drafts, []);
});

test("a promised file wins over its clipboard thumbnail and display name", async () => {
  const file = new File([], "preview.png", { type: "image/png" });
  const run = harness({ items: [{ kind: "file", name: "notes.txt" }], token: "selection" }, { files: [file], text: "notes.txt" });
  await run.paste();
  assert.deepEqual(run.nativeReads, [true]);
  assert.deepEqual(run.textInsertions, []);
  assert.deepEqual(run.transfers, []);
  assert.equal(run.drafts[0].references[0].name, "notes.txt");
});

test("Word text plus a generated image keeps text after checking for a file promise", async () => {
  const run = harness(null, { text: "Copied text from Word", files: [new File([], "image.png", { type: "image/png" })] });
  await run.paste();
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.nativeReads, [true]);
  assert.deepEqual(run.textInsertions, ["Copied text from Word"]);
});

test("screenshot-only paste transfers image bytes without waiting for native directory discovery", async () => {
  const image = new File(["screenshot bytes"], "image.png", { type: "image/png" });
  const run = harness(null, { files: [image] });
  await run.paste();
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.nativeReads, [true]);
  assert.equal(run.transfers.length, 1);
  assert.equal(new TextDecoder().decode(run.transfers[0][0].data), "screenshot bytes");
});

test("oversized text paste spills into a session scratch text file by default", async () => {
  const text = "x".repeat(1001);
  const run = harness(null, { text, types: ["text/plain"] });
  await run.paste();
  assert.equal(run.transfers.length, 1);
  assert.match(run.transfers[0][0].name, /^pasted-text-[0-9a-f]{8}\.txt$/);
  assert.equal(new TextDecoder().decode(run.transfers[0][0].data), text);
  assert.deepEqual(run.textInsertions, []);
});

test("oversized text paste stays inline when the agent cannot read local scratch", async () => {
  const text = "remote\r\n".repeat(200);
  const run = harness(null, { text, largePasteAsFile: false, types: ["text/plain"] });
  await run.paste();
  assert.deepEqual(run.transfers, []);
  assert.deepEqual(run.nativeReads, []);
  assert.deepEqual(run.created, []);
  assert.deepEqual(run.textInsertions, [text]);
  assert.deepEqual(run.errors, []);
});

test("inline oversized text paste still materializes nothing from a home draft", async () => {
  const run = harness(null, { text: "y".repeat(5000), largePasteAsFile: false, sourceSessionId: null, types: ["text/plain"] });
  await run.paste();
  assert.deepEqual(run.created, []);
  assert.deepEqual(run.transfers, []);
  assert.equal(run.textInsertions.length, 1);
});

test("remote-workspace clipboard files keep their existing attachment flow", async () => {
  const run = harness(null, { files: [new File(["notes"], "notes.txt", { type: "text/plain" })], largePasteAsFile: false });
  await run.paste();
  assert.equal(run.transfers.length, 1);
});

test("混合拖入先判大小：保留小文件、盘符和 UNC 原件引用的顺序，不读取大文件字节", async () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const code = [read("../electron/shared/composer-file-transfer.ts").replaceAll("export ", ""),
    extract(read("../src/lib/composer-file-import.ts"), "stageComposerFiles"), "stageComposerFiles"].join("\n");
  const paths = [String.raw`C:\项目 A\大文件.mp4`, String.raw`\\server\共享\大文件.zip`, "/Volumes/媒体 A/原片.mov"];
  const native = paths.map(path => ({ path, size: 100_000_001, arrayBuffer: assert.fail }));
  const stage = vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    IPC: { invoke: { composerPickFiles: "pick" } },
    invoke: async (_, files) => { assert.deepEqual(Array.from(files), native); return { token: "selected" }; },
    api: {
      getDroppedFilePath: file => file.path,
      importFiles: async (_, token, __, mode) => {
        assert.equal(token, "selected"); assert.equal(mode, "path");
        return { files: paths.map(path => ({ path, localReference: "ref" })) };
      },
      pasteFiles: async (_, files) => ({ files: files.map(file => ({ path: file.name })) }),
    },
  });
  const result = await stage([native[0], new File(["ok"], "small.txt"), ...native.slice(1)], "s", undefined, true);
  assert.deepEqual(Array.from(result.files, f => f.path), [paths[0], "small.txt", paths[1], paths[2]]);
});
