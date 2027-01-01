/**
 * Cost in the composer context inspector and the per-turn capsule, driven
 * through the real components, store, and English catalog in Electron. Only
 * the host rollup and history reads are stubbed, with deferred
 * answers so loading, refresh, and session switches are observable.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { ContextUsageInspector } from "../../apps/desktop/src/components/ContextUsageInspector";
import { latestTurnContextInspector } from "../../apps/desktop/src/lib/latest-turn-context";
import { TurnUsageCapsule } from "../../apps/desktop/src/features/chat/transcript/TurnUsageCapsule";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const calls = [];
api.getSessionCompactionModel = async () => null;
api.getSessionUsageCost = (sessionId) => new Promise((resolve, reject) => {
  calls.push({ sessionId, resolve, reject });
});
const pages = [];
api.getSession = (sessionId, options) => new Promise((resolve) => {
  pages.push({ sessionId, before: options.messageBefore, resolve });
});

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const now = new Date().toISOString();
const session = (id) => ({ id, title: id, createdAt: now, updatedAt: now });
useAppStore.setState({
  activeSessionId: "s1",
  sessions: [session("s1"), session("s2")],
  messages: [],
  providers: [
    { id: "api", name: "API", vendorKey: "openai", authKind: "api_key", models: [] },
    { id: "max", name: "Max", vendorKey: "anthropic", authKind: "oauth", models: [] },
  ],
});

const usage = (providerId, costStatus, total, tokens = 12) => ({
  operationId: providerId + tokens, providerId, costStatus, aggregation: "operation",
  inputTokens: tokens - 2, outputTokens: 2, totalTokens: tokens,
  cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
});
const bucket = (providerId, total, priced, reported, unpriced) =>
  ({ providerId, total, pricedRequests: priced, reportedRequests: reported, unpricedRequests: unpriced });

const rootNode = createRoot(document.getElementById("root"));
const settle = async () => {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 20));
};
const cells = () => Object.fromEntries([...document.querySelectorAll(".context-inspector-cost > div")]
  .map((row) => [row.querySelector("span").textContent, row.querySelector("strong").textContent]));
const timingRows = () => {
  const summary = document.querySelector(".context-inspector-summary");
  if (!summary) return {};
  return Object.fromEntries([...summary.querySelectorAll(".context-inspector-summary-row")]
    .map((row) => [row.querySelector("strong").textContent, row.querySelector(".context-inspector-summary-values").textContent]));
};
function check(condition, message) {
  if (!condition) throw new Error(message + " cells=" + JSON.stringify(cells()) + " calls=" + calls.length);
}
async function until(predicate, message) {
  for (let n = 0; n < 300; n += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(false, message);
}
const inspector = (turnUsage) => <ContextUsageInspector usage={{ inputTokens: 5, outputTokens: 1, totalTokens: 6 }} turnUsage={turnUsage}
  contextWindow={128000} tools={[]} />;

async function verifyHover(billed) {
  const schedule = window.setTimeout;
  const cancel = window.clearTimeout;
  const timers = new Map();
  let clock = 0;
  let id = 0;
  window.setTimeout = (callback, delay) => {
    timers.set(++id, { callback, due: clock + delay });
    return id;
  };
  window.clearTimeout = (key) => timers.delete(key);
  const advance = (ms) => {
    clock += ms;
    for (const [key, timer] of timers) {
      if (timer.due > clock) continue;
      timers.delete(key);
      flushSync(timer.callback);
    }
  };
  const pointer = async (node, type, relatedTarget = null) => {
    node.dispatchEvent(new PointerEvent(type, { pointerType: "mouse", bubbles: true, relatedTarget }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  };
  const panel = () => document.querySelector(".turn-usage-popover");
  const escape = () => flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  try {
    await pointer(billed, "pointerover");
    advance(99);
    check(!panel(), "quick pass opened the panel");
    await pointer(billed, "pointerout");
    advance(120);
    check(!panel(), "leave did not cancel open");
    await pointer(billed, "pointerover");
    escape();
    advance(100);
    check(!panel(), "Escape did not cancel pending hover");
    await pointer(billed, "pointerover");
    advance(100);
    const popover = panel();
    check(popover && billed.getAttribute("aria-controls") === popover.id, "hover did not open dialog");
    check(popover.textContent.includes("Cache miss") && popover.textContent.includes("75%"), "cache breakdown missing");
    await pointer(billed, "pointerout");
    advance(135);
    await pointer(popover, "pointerover");
    advance(200);
    check(panel() === popover, "crossing the gap dismissed the panel");
    const details = popover.querySelector(".usage-call-toggle");
    await pointer(details, "pointerover");
    advance(500);
    check(details.getAttribute("aria-expanded") === "false", "hover expanded the call details");
    await pointer(details, "pointerout", popover);
    check(details.getAttribute("aria-expanded") === "false", "hover changed the call details");
    flushSync(() => details.click());
    check(details.getAttribute("aria-expanded") === "true", "click did not expand the call details");
    check(popover.textContent.includes("Tool call") && popover.textContent.includes("0.25"), "call details missing");
    flushSync(() => details.click());
    check(details.getAttribute("aria-expanded") === "false", "second click did not collapse the call details");
    await pointer(popover, "pointerout");
    advance(140);
    advance(90);
    check(!panel(), "leaving both surfaces did not close");
    await pointer(billed, "pointerover");
    advance(100);
    flushSync(() => billed.click());
    await pointer(billed, "pointerout");
    advance(500);
    advance(100);
    check(panel() && billed.getAttribute("aria-expanded") === "true", "click did not pin hover preview");
    flushSync(() => billed.click());
    check(!panel(), "second click did not dismiss pinned usage");
    const tap = (node) => flushSync(() => {
      for (const type of ["pointerover", "pointerdown", "pointerup", "pointerout", "click"]) {
        node.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch" }));
      }
    });
    tap(billed);
    check(panel(), "touch without hover did not open usage");
    tap(panel().querySelector(".usage-call-toggle"));
    advance(500);
    advance(100);
    check(panel()?.querySelector(".usage-call-toggle").getAttribute("aria-expanded") === "true", "touch inside lost details");
    tap(billed);
    check(!panel(), "second tap did not close");
    tap(billed);
    tap(document.body);
    check(!panel(), "outside tap did not dismiss pinned usage");
    flushSync(() => {
      billed.focus();
      if (!document.hasFocus()) billed.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    check(panel()?.querySelector(".usage-call-toggle").getAttribute("aria-expanded") === "false", "focus did not reopen collapsed");
    flushSync(() => billed.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    check(document.activeElement.classList.contains("usage-call-toggle"), "disclosure is unreachable by keyboard");
    escape();
    check(!panel() && document.activeElement === billed, "Escape lost keyboard focus");
  } finally {
    window.setTimeout = schedule;
    window.clearTimeout = cancel;
  }
}

window.usageCostProbe = async () => {
  // Opening the inspector shows the turn at once and the session once the host answers.
  const first = usage("api", "estimated", 0.042);
  const earlier = usage("api", "reported", 0.01, 40);
  useAppStore.setState({
    messages: [{ role: "assistant", usage: first }],
    sessionHistory: { s1: { messageStart: 2000, hasMoreBefore: true } },
  });
  flushSync(() => rootNode.render(inspector(first)));
  check(!document.querySelector(".context-inspector-cost"), "closed inspector shows no cost");
  check(calls.length === 0, "closed inspector must not read the host rollup");
  check(pages.length === 0, "closed inspector must not read history");
  document.querySelector(".context-inspector-trigger").click();
  await until(() => cells()["Turn cost"] === "≈$0.042", "turn cost missing");
  const pending = () => document.querySelector(".context-statistics [role=status][aria-busy=true]");
  const loading = i18n.t("common.loading");
  await until(() => pages.length === 1, "session history was not requested");
  check(pending()?.textContent === loading, "missing localized session loading status");
  check(cells()["Session total"] === loading, "session total should be loading");
  check(document.querySelector(".context-inspector-summary[aria-busy=true]")?.textContent.includes(loading), "missing timing loading status");
  check(!document.querySelector(".context-inspector-summary")?.textContent.includes("100%"), "loading claimed a closed 100% split");
  check(calls.length === 1 && calls[0].sessionId === "s1", "one rollup read for s1");
  const scopes = document.querySelectorAll(".context-statistics [role=radio]");
  const tokenTotal = () => document.querySelector(".usage-details-heading strong")?.textContent;
  check(!tokenTotal() && pages[0].before === 2000, "partial session total shown before history");
  pages[0].resolve({ session: { messages: [{ role: "assistant", usage: earlier }], messageStart: 1000, hasMoreBefore: true } });
  await until(() => pages.length === 2, "second page not requested");
  check(!tokenTotal() && pages[1].before === 1000, "partial session total shown between pages");
  pages[1].resolve({ session: { messages: [earlier, first].map((usage) => ({ role: "assistant", usage })), hasMoreBefore: false } });
  await until(() => tokenTotal() === "52", "session total missing or duplicate operations counted");
  // The fixture session has zero elapsed time, so no split can close: the
  // total row must not claim 100% and no other-time row renders.
  check(!document.querySelector(".context-inspector-summary")?.textContent.includes("100%"), "zero-duration session claimed a closed 100% split");
  check(!document.querySelector(".context-inspector-summary")?.textContent.includes("Other time"), "zero-duration session rendered other time");
  const capacity = document.querySelector(".context-inspector-window").textContent;
  flushSync(() => scopes[0].click());
  check(tokenTotal() === "6", "request breakdown includes other requests");
  flushSync(() => scopes[1].click());
  check(tokenTotal() === "12", "turn breakdown includes other turns");
  check(document.querySelector(".context-inspector-window").textContent === capacity, "scope changed capacity");
  calls[0].resolve({ sessionId: "s1", turnCount: 2, requestCount: 4, providers: [bucket("api", 1.25, 3, 3, 1)] });
  await until(() => cells()["Session total"] === "≥$1.25", "session lower bound missing");

  // Another billed request refreshes in place; the old figure stays until then.
  flushSync(() => rootNode.render(inspector(usage("api", "reported", 0.05, 20))));
  await until(() => calls.length === 2, "a new request did not refresh the rollup");
  check(cells()["Turn cost"] === "$0.05", "provider-billed turn cost");
  check(cells()["Session total"] === "≥$1.25", "refresh must not flash a spinner");
  calls[1].resolve({ sessionId: "s1", turnCount: 2, requestCount: 4, providers: [bucket("api", 1.5, 4, 4, 0)] });
  await until(() => cells()["Session total"] === "$1.50", "refreshed session total missing");

  // A session switch never shows the previous session's spend, and a late s1 answer is dropped.
  flushSync(() => rootNode.render(inspector(usage("api", "reported", 0.07, 30))));
  await until(() => calls.length === 3, "third read");
  flushSync(() => scopes[2].click());
  flushSync(() => useAppStore.setState({ sessionHistory: { s1: { messageStart: 900, hasMoreBefore: true } } }));
  await until(() => pages.length === 3 && pending(), "changed history window did not reload");
  flushSync(() => useAppStore.setState({ activeSessionId: "s2", messages: [{ role: "assistant", usage: earlier }] }));
  flushSync(() => rootNode.render(inspector(usage("max", "estimated", 0.3, 40))));
  await until(() => calls.at(-1).sessionId === "s2", "s2 was not read");
  check(cells()["Session total"] === loading, "s2 must not show s1's total");
  pages[2].resolve({ session: { messages: [{ role: "assistant", usage: first }], messageStart: 100, hasMoreBefore: true } });
  calls[2].resolve({ sessionId: "s1", turnCount: 9, requestCount: 9, providers: [bucket("api", 99, 9, 9, 0)] });
  await settle();
  check(cells()["Session total"] === loading, "a late s1 answer leaked into s2");
  check(pages.length === 3 && tokenTotal() === "40", "stale history continued paging or leaked into s2");
  check(cells()["Turn cost"] === "Subscription", "subscription turn is named");
  calls.at(-1).resolve({ sessionId: "s2", turnCount: 1, requestCount: 1, providers: [bucket("max", 0.3, 1, 0, 0)] });
  await until(() => cells()["Session total"] === "Subscription", "subscription session total");
  const help = document.querySelector(".context-inspector-cost strong").getAttribute("title");
  check(/About \$0\.30 at API prices/.test(help), "subscription help: " + help);

  const mixed = latestTurnContextInspector([
    { id: "legacy", role: "assistant", content: "progress", usage: { ...usage("max", "reported", 1), operationId: undefined } },
    { id: "resume", role: "assistant", content: "done", usage: usage("api", "reported", 1) },
  ], {}, useAppStore.getState().providers);
  flushSync(() => rootNode.render(<ContextUsageInspector {...mixed} />));
  check(cells()["Turn cost"] === "$1.00", "legacy subscription added to API spend");

  // The capsule carries a billed turn's price inline; subscription turns stay quiet.
  flushSync(() => rootNode.render(<>
    <div id="billed"><TurnUsageCapsule usage={{ ...first, cacheReadTokens: 30, cacheWriteTokens: 0,
      modelCall: { durationMs: 1000, firstTokenMs: 250, stopReason: "toolUse" } }} throughput={50}
      usageByModel={[{ ...first, modelId: "solo", cacheReadTokens: 30 }]} /></div>
    <div id="sub"><TurnUsageCapsule usage={usage("max", "estimated", 0.5)} throughput={50} /></div>
  </>));
  await settle();
  const billed = document.querySelector("#billed .turn-usage-capsule");
  check(billed.querySelector(".turn-usage-cost-value")?.textContent === "≈$0.042", "capsule price missing");
  check(billed.getAttribute("aria-label").endsWith("Cost ≈$0.042"), "capsule aria lacks the price");
  check(!document.querySelector("#sub .turn-usage-cost-value"), "subscription turn must not show a price inline");
  await verifyHover(billed);
  billed.click();
  await until(() => document.querySelector(".turn-usage-cost strong")?.textContent === "≈$0.042", "popover cost row");
  const note = document.querySelector(".turn-usage-cost-help")?.textContent;
  check(note === "Estimated from the model's list prices.", "popover explanation: " + note);
  check(document.querySelector(".usage-model-name")?.textContent === "solo", "单模型任务也应列出模型用量");

  // 故意让供应商总量不含缓存，验证排序、占比和展开后的明细沿用同一口径。
  const models = [
    { modelId: "mcp:example/gemini-4-neon", thinkingLevels: ["medium"], inputTokens: 4, outputTokens: 1, totalTokens: 5 },
    { modelId: "large", thinkingLevels: ["high", "medium"], inputTokens: 2, cacheReadTokens: 10, cacheWriteTokens: 1,
      outputTokens: 2, reasoningTokens: 1, totalTokens: 4 },
  ];
  const renderModels = (inputTokens) => flushSync(() => rootNode.render(<TurnUsageCapsule
    usage={{ inputTokens, cacheReadTokens: 10, cacheWriteTokens: 1, outputTokens: 3, totalTokens: 9 }}
    mainUsage={{ inputTokens: 4, outputTokens: 1, totalTokens: 5 }}
    taskLabel="Worked for 0m 15s" taskSegments={[
      { durationMs: 10000, tokens: 15, status: "completed" },
      { durationMs: 5000, tokens: 5, status: "completed" },
    ]}
    usageByModel={models} />));
  renderModels(6);
  flushSync(() => document.querySelector(".turn-usage-capsule").click());
  check(document.querySelector(".turn-usage-total").textContent === "Total 20", "胶囊应显示含子代理与缓存的合计");
  check(document.querySelector(".turn-usage-duration").textContent.includes("15s"), "胶囊缺少任务用时");
  const segments = [...document.querySelectorAll(".usage-details .usage-metric")]
    .filter(row => row.firstElementChild.textContent.startsWith("Segment "));
  check(segments.length === 2 && segments[0].lastElementChild.textContent === "10s · 15" &&
    segments[1].lastElementChild.textContent === "5s · 5", "浮层应保留各段用量和用时");
  check(document.querySelector(".usage-details-heading strong").textContent === "20", "浮层合计应包含所有模型");
  const [large, small] = document.querySelectorAll(".usage-model-toggle");
  check(large.querySelector(".usage-model-name").textContent === "large high/medium" &&
    large.querySelector(".usage-model-name small")?.textContent === "high/medium" &&
    large.textContent.includes("75%") && small.textContent.includes("25%"), "分模型顺序或占比错误");
  const mcpName = small.querySelector(".usage-model-name");
  check(mcpName.textContent === "gemini-4-neon medium" && mcpName.title === models[0].modelId, "外挂模型应显示名称和档位，悬停显示完整标识");
  check(mcpName.querySelector("small")?.textContent === "medium", "外挂模型和普通模型的档位样式应一致");
  flushSync(() => large.click());
  const breakdown = document.getElementById(large.getAttribute("aria-controls"));
  check(breakdown.getAttribute("aria-hidden") === "false" && large.children[1].textContent === "15",
    "展开时应显示含缓存的精确总量");
  const metrics = [...breakdown.querySelectorAll(".usage-metric")].map(row => row.textContent);
  check(["Input13", "Cache read10", "Cache miss2", "Cache write1", "Output2", "Reasoning1", "Response1"]
    .every(value => metrics.includes(value)), "展开明细错误：" + metrics);
  flushSync(() => small.click());
  check(large.getAttribute("aria-expanded") === "false" && small.getAttribute("aria-expanded") === "true",
    "切换模型没有收起上一行");
  renderModels(5);
  check(document.querySelector(".usage-models").textContent.includes("Incomplete usage") &&
    !document.querySelector(".usage-model-share"), "分项超出总量时不能展示误导性占比");

  // A settled session with a real elapsed span closes its timing split: four
  // rows whose shares add up to 100% and a 100% total. While earlier history is
  // pending, neither the other-time row nor the 100% total is shown.
  const nowMs = Date.parse(now);
  const at = (offset) => new Date(nowMs - 10_000 + offset).toISOString();
  useAppStore.setState({
    sessions: [...useAppStore.getState().sessions, { id: "s3", title: "s3", createdAt: at(0), updatedAt: at(10_000) }],
    activeSessionId: "s3",
    messages: [
      { role: "assistant", createdAt: at(0), providerWaitMs: 1_000, modelStreamDurationMs: 2_000, status: "complete", usage: first },
      { role: "tool", createdAt: at(3_000), toolCompletedAt: at(6_000), toolDurationMs: 3_000 },
    ],
    sessionHistory: {},
  });
  flushSync(() => rootNode.render(inspector(first)));
  document.querySelector(".context-inspector-trigger").click();
  await until(() => timingRows()["Other time"] !== undefined,
    "other time row missing for a timed session: " + JSON.stringify(timingRows()));
  const settledRows = timingRows();
  check(settledRows["Total session time"] === "10s · 100%", "session total did not close at 100%: " + settledRows["Total session time"]);
  check(settledRows["Network request"] === "1s · 10%", "network share: " + settledRows["Network request"]);
  check(settledRows["Model response time"] === "2s · 20%", "model share: " + settledRows["Model response time"]);
  check(settledRows["Tool call time"] === "3s · 30%", "tool share: " + settledRows["Tool call time"]);
  check(settledRows["Other time"] === "4s · 40%", "other share: " + settledRows["Other time"]);
  const shares = ["Network request", "Model response time", "Tool call time", "Other time"]
    .map((label) => Number.parseInt(settledRows[label].split(" · ").at(-1), 10));
  check(shares.reduce((sum, value) => sum + value, 0) === 100, "timing shares do not add up to 100: " + shares.join(","));

  flushSync(() => useAppStore.setState({ sessionHistory: { s3: { messageStart: 500, hasMoreBefore: true } } }));
  await until(() => pages.at(-1)?.sessionId === "s3", "s3 history was not requested");
  const loadingRows = timingRows();
  check(loadingRows["Total session time"] === "10s", "loading session total claimed a closed share: " + loadingRows["Total session time"]);
  check(loadingRows["Network request"] === loading, "loading timing row is missing the loading label");
  check(!("Other time" in loadingRows), "other time rendered while history was loading: " + JSON.stringify(loadingRows));

  flushSync(() => rootNode.unmount());
  return { passed: true };
};
`;

test("cost shows per turn and per session, refreshes in place, and never crosses sessions", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-usage-cost-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div class="main-pane"><div id="root"></div></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      offscreen: process.platform === "win32" } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("USAGE_COST_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.usageCostProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("USAGE_COST_PROBE "));
    assert.ok(line, output.slice(-6000));
    assert.equal(JSON.parse(line.slice("USAGE_COST_PROBE ".length)).passed, true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
