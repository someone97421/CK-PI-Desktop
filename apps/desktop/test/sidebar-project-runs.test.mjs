import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  projectRunSummaryIsLive,
  sidebarRunningSessions,
  summarizeProjectRuns,
  totalRunningProjects,
} = await import("../src/lib/sidebar-project-runs.ts");

const sessions = (...ids) => ids.map((id) => ({ id }));

test("主轮结束后，最后一个后台任务结束才撤下会话与项目运行标记", () => {
  const turns = Object.freeze({ a: false, b: true });
  const live = {
    bySession: { a: [{ status: "running" }, { status: "running" }], b: [{ status: "running" }] },
    runningBashBySession: { a: 2, b: 1 },
  };
  const display = () => sidebarRunningSessions(turns, live);
  const group = () => summarizeProjectRuns(sessions("a"), display(), {});
  assert.equal(summarizeProjectRuns(sessions("a", "b"), display(), {}).running, 2);
  assert.equal(turns.a, false);
  assert.deepEqual(summarizeProjectRuns(sessions("a"), display(), { a: [{}] }), { running: 0, waiting: 1, total: 1 });
  live.bySession.a[0].status = "failed";
  live.runningBashBySession.a = 0;
  assert.equal(display().a, true);
  live.runningBashBySession.a = 1;
  live.bySession.a[1].status = "completed";
  assert.equal(projectRunSummaryIsLive(group()), true);
  delete live.runningBashBySession.a;
  assert.equal(display().a, false);
  assert.equal(projectRunSummaryIsLive(group()), false);
  assert.equal(display().b, true);
});

test("counts running and permission-blocked sessions separately", () => {
  const summary = summarizeProjectRuns(
    sessions("a", "b", "c", "d"),
    { a: true, b: true, d: true },
    { c: [{}] },
  );
  // `d` runs but its permission list is absent, so it is not a wait.
  assert.deepEqual(summary, { running: 3, waiting: 1, total: 4 });
});

test("a session waiting for permission is not also counted as running", () => {
  // The store can hold both flags; the row shows the permission dot, so the
  // group must not double-count the same session.
  const summary = summarizeProjectRuns(sessions("a"), { a: true }, { a: [{}] });
  assert.deepEqual(summary, { running: 0, waiting: 1, total: 1 });
});

test("an empty project is not live", () => {
  const summary = summarizeProjectRuns([], {}, {});
  assert.deepEqual(summary, { running: 0, waiting: 0, total: 0 });
  assert.equal(projectRunSummaryIsLive(summary), false);
});

test("totalRunningProjects counts groups with live work, not sessions", () => {
  const running = summarizeProjectRuns(sessions("a", "b"), { a: true, b: true }, {});
  const waiting = summarizeProjectRuns(sessions("c"), {}, { c: [{}] });
  const idle = summarizeProjectRuns(sessions("d"), {}, {});
  assert.equal(totalRunningProjects([running, waiting, idle]), 2);
});

test("the sidebar renders both affordances for live projects", async () => {
  const sidebar = await readFile(
    new URL("../src/components/Sidebar.tsx", import.meta.url),
    "utf8",
  );
  // The header, not the session rows, owns the affordances: the collapsed
  // group body is `inert`, so a row-level marker disappears exactly when the
  // answer matters. Guard the wiring that keeps them on the header.
  assert.match(sidebar, /const runSummary = summarizeProjectRuns\(/);
  assert.match(sidebar, /running: displayRunning\[session.id\] \|\| Boolean\(hasRunningWorker\)/);
  assert.match(sidebar, /summarizeProjectRuns\(\s*entry.sessions,\s*displayRunning,/);
  assert.match(sidebar, /<RemoteProjectGroups[^>]*runningSessions=\{displayRunning\}/);
  assert.match(sidebar, /runIsLive \? <ProjectRunBadge summary=\{runSummary\} \/>/);
  assert.match(sidebar, /runIsLive \? <ProjectRunRail summary=\{runSummary\} \/>/);
  assert.match(sidebar, /\{entry\.name\}<\/span>[\s\S]{0,220}ProjectRunBadge/);
});

test("remote project groups carry the same affordances", async () => {
  const remote = await readFile(
    new URL("../src/components/remote/RemoteProjectGroups.tsx", import.meta.url),
    "utf8",
  );
  assert.match(remote, /summarizeProjectRuns\(sessions, runningSessions, pendingPermissions\)/);
  assert.match(remote, /runIsLive \? <ProjectRunRail summary=\{runSummary\} \/>/);
  assert.match(remote, /runIsLive \? <ProjectRunBadge summary=\{runSummary\} \/>/);
});

test("both affordance colours resolve through theme tokens", async () => {
  const css = await readFile(
    new URL("../src/styles/sidebar-threads.css", import.meta.url),
    "utf8",
  );
  const block = css.slice(css.indexOf(".project-run-badges"));
  assert.ok(block.length > 0, "the affordance stylesheet block must exist");
  // A literal colour here would be pinned out of every contributed theme.
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(block, /\b(?:rgb|hsl)a?\(/);
  assert.doesNotMatch(block, /var\(--(?:gray|accent|color)-/);
  assert.match(block, /--ds-warning/);
  assert.match(block, /--ds-purple/);
  // Motion is decoration only: it must be dropped under reduced motion.
  assert.match(block, /@media \(prefers-reduced-motion: reduce\)/);
});
