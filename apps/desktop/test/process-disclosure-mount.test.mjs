import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const server = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  esbuild: { jsx: "automatic" },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});
test.after(() => server.close());

const { TurnProcess } = await server.ssrLoadModule("/src/features/chat/transcript/TurnProcess.tsx");
const { ProcessActivityGroup } = await server.ssrLoadModule(
  "/src/features/chat/transcript/ProcessActivityGroup.tsx",
);
const { ActivityGroup } = await server.ssrLoadModule(
  "/src/features/chat/transcript/ActivityGroup.tsx",
);
const { TranscriptSearchContext } = await server.ssrLoadModule(
  "/src/lib/transcript-search-context.ts",
);

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });

const probe = createElement("span", { "data-child-probe": "true" }, "mounted");
const tool = (id) => ({
  kind: "tool",
  message: {
    id,
    role: "tool",
    content: "",
    toolName: "Read",
    createdAt: "2026-09-17T00:00:00.000Z",
  },
});
const answer = { kind: "message", message: { id: "answer", role: "assistant", content: "Done" } };

function render(element, context) {
  const tree = context
    ? createElement(TranscriptSearchContext.Provider, { value: context }, element)
    : element;
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, tree));
}

function turnProps(isActive, processParts = [{ kind: "activity", items: [tool("tool-0"), tool("tool-1")] }]) {
  return {
    turnId: "turn",
    processParts,
    turnParts: [...processParts, answer],
    visibleSteps: 2,
    isActive,
    failed: false,
    children: probe,
  };
}

function disclosure(open, parentVisible = true) {
  return {
    open,
    parentVisible,
    toggle() {},
    collapse() {},
    claim() {},
    reveal() {},
    titleRef: { current: null },
    bodyRef: { current: null },
    bodyEvents: {},
  };
}

test("a settled turn process keeps its body container but mounts no children", () => {
  const html = render(createElement(TurnProcess, turnProps(false)));
  assert.match(html, /aria-expanded="false"/);
  const controls = html.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(controls);
  assert.match(html, new RegExp(`<div id="${controls}" class="turn-process-body" hidden=""`));
  assert.doesNotMatch(html, /data-child-probe/, "collapsed turn process mounted its children");
  // Header metadata still reads without the body.
  assert.match(html, />2 tools</);
});

test("a live turn process and a search reveal mount the children", () => {
  const live = render(createElement(TurnProcess, turnProps(true)));
  assert.match(live, /data-child-probe/);
  assert.doesNotMatch(live, /class="turn-process-body" hidden/);

  const revealed = render(createElement(TurnProcess, turnProps(false)), {
    sessionId: "session",
    messageId: "tool-1",
    query: "tool",
    requestId: 7,
  });
  assert.match(revealed, /aria-expanded="true"/);
  assert.match(revealed, /data-child-probe/);
  assert.doesNotMatch(revealed, /class="turn-process-body" hidden/);

  const elsewhere = render(createElement(TurnProcess, turnProps(false)), {
    sessionId: "session",
    messageId: "not-in-process",
    query: "tool",
    requestId: 8,
  });
  assert.match(elsewhere, /aria-expanded="false"/);
  assert.doesNotMatch(elsewhere, /data-child-probe/);
});

test("a folded activity group keeps its header but mounts no children", () => {
  const items = [tool("tool-0"), tool("tool-1")];
  const folded = render(
    createElement(ProcessActivityGroup, {
      items,
      active: false,
      disclosure: disclosure(false),
      children: probe,
    }),
  );
  assert.match(folded, /aria-expanded="false"/);
  assert.match(folded, /class="process-activity-body" hidden=""/);
  assert.doesNotMatch(folded, /data-child-probe/, "folded activity group mounted its children");
  assert.match(folded, /tool-activity-header/);
  assert.doesNotMatch(folded, /diff-counts/);

  const open = render(
    createElement(ProcessActivityGroup, {
      items,
      active: false,
      disclosure: disclosure(true),
      children: probe,
    }),
  );
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /data-child-probe/);
  assert.doesNotMatch(open, /class="process-activity-body" hidden/);

  // A group under a collapsed parent never mounts, even with its own choice open.
  const parentCollapsed = render(
    createElement(ProcessActivityGroup, {
      items,
      active: false,
      disclosure: disclosure(true, false),
      children: probe,
    }),
  );
  assert.match(parentCollapsed, /class="process-activity-body" hidden=""/);
  assert.doesNotMatch(parentCollapsed, /data-child-probe/);
});

const edit = (id, additions, deletions) => ({
  ...tool(id).message, toolName: "Edit", toolStatus: "success",
  toolResult: { details: { root: "workspace", review: {
    version: 1, snapshotId: id, messageId: id, path: "file.ts", operation: "edit",
    status: "modified", state: "active", additions, deletions,
  } } },
});

test("每张子代理卡片只汇总自己的成功编辑，无改动时不显示计数", async () => {
  const { SubagentTopology } = await server.ssrLoadModule("/src/features/chat/transcript/SubagentTopology.tsx");
  const worker = (id, messages) => ({
    kind: "tool",
    message: { ...tool(id).message, toolName: "Task", toolCallId: id, toolStatus: "success",
      toolArgs: { agent: "worker", task: id }, toolResult: { details: { delegationId: id, status: "completed" } } },
    delegate: { items: messages.map(message => ({ kind: "tool", message: { ...message, parentToolCallId: id } })) },
  });
  const first = edit("a", 3, 2);
  const html = render(createElement(SubagentTopology, { items: [
    worker("first", [first, first, edit("b", 4, 1)]), worker("second", [edit("c", 11, 0)]),
    worker("reader", [tool("read").message]),
  ] }));
  const [, a, b, c] = html.split('class="subagent-topology-node-steps"');
  assert.match(a, /diff-count-add">\+7<.*diff-count-del">−3</);
  assert.match(b, /diff-count-add">\+11</);
  assert.doesNotMatch(b, /diff-count-del/);
  assert.doesNotMatch(c, /diff-counts/);
});

test("折叠操作组按快照汇总直接与脚本内的编辑，展开时不重复显示", () => {
  const first = edit("a", 3, 2);
  const items = [
    { kind: "tool", message: first },
    { kind: "tool", message: { ...tool("script").message, toolName: "codemode" }, nested: [first, edit("b", 4, 1)] },
    { kind: "tool", message: { ...edit("failed", 100, 100), toolStatus: "error" } },
  ];
  const group = open => render(createElement(ProcessActivityGroup, { items, active: false, disclosure: disclosure(open) }));
  const folded = group(false);
  assert.match(folded, /class="diff-count-add">\+7<\/span><span class="diff-count-del">−3<\/span>/);
  assert.doesNotMatch(group(true), /diff-counts/);
});

test("a singleton group mounts its children when its parent is visible", () => {
  const singleton = render(
    createElement(ProcessActivityGroup, {
      items: [tool("tool-0")],
      active: false,
      disclosure: disclosure(false),
      children: probe,
    }),
  );
  assert.match(singleton, /data-child-probe/);
  assert.doesNotMatch(singleton, /class="process-activity-body" hidden/);
});

test("a folded subagent topology card keeps its header and mounts no body content", () => {
  const task = {
    kind: "tool",
    message: {
      id: "task-0",
      role: "tool",
      content: "",
      toolName: "Task",
      toolCallId: "call",
      status: "complete",
      createdAt: "2026-09-17T00:00:00.000Z",
    },
    delegate: {
      items: [{
        kind: "answer",
        message: {
          id: "child",
          role: "assistant",
          content: "child answer",
          status: "complete",
          parentToolCallId: "call",
        },
      }],
    },
  };
  const html = render(createElement(ActivityGroup, {
    items: [task],
    isActive: false,
    turnActive: false,
  }));
  const controls = html.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(controls);
  assert.match(html, new RegExp(`id="${controls}" class="tool-activity-collapse" aria-hidden="true" inert="" hidden=""`));
  assert.doesNotMatch(html, /tool-activity-body/, "folded topology card mounted its body");
  assert.match(html, /subagent-activity-metrics/);
});
