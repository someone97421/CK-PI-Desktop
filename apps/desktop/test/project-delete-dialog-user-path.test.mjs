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
const settingsProjectsFixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { ProjectsPage } from "../../apps/desktop/src/pages/ProjectsPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({
  lng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

const hostGroups = [
  {
    id: "group-multi",
    name: "MultiFolder",
    primaryPath: "/private/tmp/multi-a",
    roots: [
      { path: "/private/tmp/multi-a", name: "multi-a", position: 0 },
      { path: "/private/tmp/multi-b", name: "multi-b", position: 1 },
    ],
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    lastOpenedAt: 2000,
    legacy: false,
  },
];
const removeCalls = [];
const stopCalls = [];
let clearCalls = 0;

localStorage.setItem(
  "pi.desktop.recentProjects",
  JSON.stringify([
    { path: "/private/tmp/multi-a", name: "MultiFolder", openedAt: 2000 },
    { path: "/private/tmp/multi-b", name: "multi-b", openedAt: 1500 },
  ]),
);

window.piDesktop = {
  platform: "darwin",
  channels: IPC,
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === IPC.invoke.projectGroupList) {
      return { ok: true, data: { groups: [...hostGroups] } };
    }
    if (channel === IPC.invoke.projectRemove) {
      removeCalls.push(payload);
      if (useAppStore.getState().runningSessions.secondary) {
        return { ok: false, error: { code: "CONFLICT", message: "project has running sessions" } };
      }
      if (payload?.deleteGroup === true) {
        hostGroups.length = 0;
        return {
          ok: true,
          data: {
            removed: true,
            sessionsRemoved: 1,
            removedPaths: ["/private/tmp/multi-a", "/private/tmp/multi-b"],
          },
        };
      }
      return { ok: true, data: { removed: true, sessionsRemoved: 0, removedPaths: [payload?.path] } };
    }
    if (channel === IPC.invoke.projectSet) {
      return { ok: false, error: { code: "INVALID_ARGUMENT", message: "fallback directory missing" } };
    }
    if (channel === IPC.invoke.projectClear) {
      clearCalls += 1;
      return { ok: true, data: {} };
    }
    if (channel === IPC.invoke.sessionList) {
      return { ok: true, data: { sessions: [] } };
    }
    if (channel === IPC.invoke.onboardingGet) {
      return { ok: true, data: {} };
    }
    return { ok: true, data: {} };
  },
};

useAppStore.setState({
  sessions: [{ id: "secondary", title: "Running on second root", projectPath: "/private/tmp/multi-b",
    createdAt: "2026-11-17T09:00:00Z", updatedAt: "2026-11-17T09:00:00Z", messageCount: 1 }],
  openProjectPaths: ["/missing/fallback", "/private/tmp/multi-a"],
  openProjects: [
    { path: "/missing/fallback", name: "missing" },
    { path: "/private/tmp/multi-a", name: "MultiFolder" },
  ],
  workspace: { path: "/private/tmp/multi-a", name: "MultiFolder" },
  activeProjectPath: "/private/tmp/multi-a",
  projectMeta: { "/private/tmp/multi-a": { name: "MultiFolder" } },
  runningSessions: { secondary: true },
  abortSession: async (id) => {
    stopCalls.push(id);
    useAppStore.setState({ runningSessions: {} });
  },
});

const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(ProjectsPage)));

const frame = () => new Promise(requestAnimationFrame);
async function until(predicate, message) {
  for (let n = 0; n < 120; n += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message + " rows=" + document.querySelectorAll(".projects-row").length);
}

window.settingsProjectsDeleteProbe = async () => {
  await until(() => document.querySelector(".projects-row"), "project row did not load");
  flushSync(() => document.querySelector(".projects-row").click());
  const openDelete = async () => {
    await until(() => document.querySelector(".projects-icon-btn"), "detail actions did not open");
    flushSync(() => document.querySelector(".projects-icon-btn").click());
    await until(() => document.querySelector('[data-action="delete-project"]'), "delete menu item did not render");
    flushSync(() => document.querySelector('[data-action="delete-project"]').click());
    await until(() => document.querySelector('[data-action="delete-project"][data-armed="true"]'), "delete menu did not arm");
    if (removeCalls.length || stopCalls.length || document.querySelector(".project-delete-dialog")) {
      throw new Error("first click must only arm deletion");
    }
    flushSync(() => document.querySelector('[data-action="delete-project"]').click());
    await until(() => document.querySelector(".project-delete-dialog-confirm"), "stop confirmation did not open");
  };
  await openDelete();
  flushSync(() => document.querySelector(".project-instructions-dialog-close").click());
  if (removeCalls.length || stopCalls.length || document.querySelector(".project-delete-dialog")) {
    throw new Error("closing the dialog must not stop or delete anything");
  }
  await openDelete();
  flushSync(() => document.querySelector(".project-delete-dialog-confirm").click());
  await until(
    () => !document.querySelector(".project-delete-dialog") && document.querySelectorAll(".projects-row").length === 0,
    "project did not disappear after confirmation",
  );
  const state = useAppStore.getState();
  const remainingRecents = JSON.parse(localStorage.getItem("pi.desktop.recentProjects") || "[]");
  flushSync(() => rootNode.unmount());
  return {
    passed: true,
    removeCalls,
    stopCalls,
    clearCalls,
    workspace: state.workspace,
    activeProjectPath: state.activeProjectPath ?? null,
    remainingRecents,
  };
};
`;

test("Settings Projects stops a secondary root before deleting the group even when fallback activation fails", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-projects-page-delete-ui-"));
  try {
    await build({
      stdin: { contents: settingsProjectsFixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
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
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 960, height: 680,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("SETTINGS_PROJECTS_DELETE_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.settingsProjectsDeleteProbe()")));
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("SETTINGS_PROJECTS_DELETE_PROBE "));
    assert.ok(line, output.slice(-6000));
    assert.deepEqual(JSON.parse(line.slice("SETTINGS_PROJECTS_DELETE_PROBE ".length)), {
      passed: true,
      removeCalls: [{ path: "/private/tmp/multi-a", deleteGroup: true }],
      stopCalls: ["secondary"],
      clearCalls: 1,
      workspace: null,
      activeProjectPath: null,
      remainingRecents: [],
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
