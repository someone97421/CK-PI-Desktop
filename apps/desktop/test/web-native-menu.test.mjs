import test from "node:test";
import assert from "node:assert/strict";
import { executeWebNativeMenuAction } from "../src/lib/web-native-menu.ts";

class FakeDataTransfer {
  #data = new Map();
  files = [];
  items = {
    add: (file) => {
      this.files.push(file);
    },
  };
  setData(type, value) {
    this.#data.set(type, value);
  }
  getData(type) {
    return this.#data.get(type) ?? "";
  }
}

class FakeClipboardEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.clipboardData = init.clipboardData ?? null;
  }
}

function createFakeEditor(initialSelection = "selected") {
  const focusCalls = [];
  const dispatched = [];
  const range = {
    startContainer: { id: "node-1" },
    endContainer: { id: "node-1" },
    cloneRange() {
      return { ...this, cloned: true };
    },
  };
  const addedRanges = [];
  const selection = {
    rangeCount: 1,
    getRangeAt: () => range,
    removeAllRanges: () => { addedRanges.length = 0; },
    addRange: (r) => { addedRanges.push(r); },
    toString: () => initialSelection,
  };
  const editor = {
    tagName: "DIV",
    isConnected: true,
    focus: (opts) => { focusCalls.push(opts); },
    contains: (node) => node === range.startContainer || node === range.endContainer,
    dispatchEvent: (event) => {
      dispatched.push(event);
      if (editor.onPaste) editor.onPaste(event);
      return !event.defaultPrevented;
    },
    onPaste: null,
  };
  return { editor, focusCalls, dispatched, selection, addedRanges };
}

function installGlobals({ editor, selection, execCommand, clipboard }) {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    DataTransfer: globalThis.DataTransfer,
    ClipboardEvent: globalThis.ClipboardEvent,
  };
  globalThis.document = {
    activeElement: editor,
    execCommand,
  };
  globalThis.window = {
    getSelection: () => selection,
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard },
  });
  globalThis.DataTransfer = FakeDataTransfer;
  globalThis.ClipboardEvent = FakeClipboardEvent;
  return () => {
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
    globalThis.DataTransfer = saved.DataTransfer;
    globalThis.ClipboardEvent = saved.ClipboardEvent;
  };
}

test("undo, redo, copy, and cut invoke document.execCommand and fall back to clipboard.writeText", async () => {
  const commands = [];
  const written = [];
  const { editor, selection, focusCalls } = createFakeEditor("复制内容");
  const restore = installGlobals({
    editor,
    selection,
    execCommand: (cmd) => {
      commands.push(cmd);
      return cmd !== "copy" && cmd !== "cut";
    },
    clipboard: {
      writeText: async (text) => { written.push(text); },
    },
  });
  try {
    await executeWebNativeMenuAction("undo");
    await executeWebNativeMenuAction("redo");
    await executeWebNativeMenuAction("copy");
    await executeWebNativeMenuAction("cut");
    assert.deepEqual(commands, ["undo", "redo", "copy", "cut", "delete"]);
    assert.deepEqual(written, ["复制内容", "复制内容"]);
    assert.ok(focusCalls.length >= 1);
  } finally {
    restore();
  }
});

test("paste reads text and image from clipboard.read, restores selection, and dispatches paste event", async () => {
  const { editor, selection, dispatched, focusCalls, addedRanges } = createFakeEditor("");
  const received = [];
  editor.onPaste = (event) => {
    received.push({
      text: event.clipboardData.getData("text/plain"),
      files: event.clipboardData.files.map((f) => ({ name: f.name, type: f.type })),
    });
    event.preventDefault();
  };
  const restore = installGlobals({
    editor,
    selection,
    execCommand: () => false,
    clipboard: {
      read: async () => {
        // Simulate losing focus while browser handles clipboard read.
        globalThis.document.activeElement = null;
        return [
          {
            types: ["image/png", "text/plain"],
            getType: async (type) =>
              type === "image/png"
                ? new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" })
                : new Blob(["hello web paste"], { type: "text/plain" }),
          },
        ];
      },
    },
  });
  try {
    await executeWebNativeMenuAction("paste");
    assert.equal(focusCalls.length, 1);
    assert.equal(addedRanges.length, 1);
    assert.equal(dispatched.length, 1);
    assert.deepEqual(received, [
      {
        text: "hello web paste",
        files: [{ name: "pasted-image-1.png", type: "image/png" }],
      },
    ]);
  } finally {
    restore();
  }
});

test("paste falls back to readText and insertText when paste event is not intercepted", async () => {
  const commands = [];
  const { editor, selection } = createFakeEditor("");
  const restore = installGlobals({
    editor,
    selection,
    execCommand: (cmd, _ui, value) => {
      commands.push({ cmd, value });
      return true;
    },
    clipboard: {
      read: async () => { throw new Error("read unsupported"); },
      readText: async () => "纯文本降级",
    },
  });
  try {
    await executeWebNativeMenuAction("paste");
    assert.deepEqual(commands, [{ cmd: "insertText", value: "纯文本降级" }]);
  } finally {
    restore();
  }
});

test("paste reports clear error when clipboard API is unavailable or denied", async () => {
  const { editor, selection } = createFakeEditor("");
  const restoreHttp = installGlobals({
    editor,
    selection,
    execCommand: () => false,
    clipboard: undefined,
  });
  try {
    await assert.rejects(
      executeWebNativeMenuAction("paste"),
      /安全上下文.*快捷键粘贴/,
    );
  } finally {
    restoreHttp();
  }

  const restoreDenied = installGlobals({
    editor,
    selection,
    execCommand: () => false,
    clipboard: {
      readText: async () => {
        const err = new Error("denied");
        err.name = "NotAllowedError";
        throw err;
      },
    },
  });
  try {
    await assert.rejects(
      executeWebNativeMenuAction("paste"),
      /未允许读取剪贴板/,
    );
  } finally {
    restoreDenied();
  }
});
