import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/settings-save.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture(normalize = () => {}) {
  const initial = { theme: "system", fontScale: 1.25, fontFamily: "Legacy", appearance: { dark: { background: "#121212" } }, future: true };
  let state = { settings: initial };
  const writes = [];
  const starts = new Map();
  const store = { getState: () => state, setState: (patch) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  } };
  const api = { setSettings: (settings) => new Promise((resolve, reject) => {
    normalize(settings);
    const index = writes.length;
    const write = { settings, resolve, reject };
    writes.push(write);
    starts.get(index)?.(write);
  }) };
  const exports = {};
  new Function("require", "exports", compiled)((name) => {
    if (name === "./api") return { api };
    if (name === "../stores/app-store") return { useAppStore: store };
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return {
    ...exports, initial, store, writes,
    started: (index) => writes[index] ? Promise.resolve(writes[index]) : new Promise((resolve) => starts.set(index, resolve)),
  };
}

test("only edited fields roll back, preserving external theme updates before and during a save", async () => {
  const f = fixture();
  for (const during of [false, true]) {
    const theme = during ? "plugin:during" : "plugin:before";
    const changeTheme = () => f.store.setState({ settings: { ...f.store.getState().settings, theme } });
    if (!during) changeTheme();
    const index = f.writes.length;
    const promise = f.saveSettingsPatch({ appearance: { light: { accent: "#ABCDEF" } } });
    const rejected = assert.rejects(promise, /offline/);
    const write = await f.started(index);
    if (during) changeTheme();
    write.reject(new Error("offline"));
    await rejected;
    assert.deepEqual(f.store.getState().settings, { ...f.initial, theme });
    assert.equal(f.getSettingsSaveError(), true);
  }
});

for (const firstSucceeds of [false, true]) {
  test(`navigation keeps one baseline and queue when first write ${firstSucceeds ? "succeeds" : "fails"}`, async () => {
    const f = fixture();
    const a = { ...f.initial.appearance, light: { accent: "#111111" } };
    const b = { ...a, light: { accent: "#222222" } };
    let oldNotifications = 0;
    const unmount = f.subscribeSettingsSaveError(() => { oldNotifications += 1; });
    const first = f.saveSettingsPatch({ appearance: a });
    const firstResult = firstSucceeds ? first : assert.rejects(first, /first failed/);
    const firstWrite = await f.started(0);
    unmount();
    let newNotifications = 0;
    const unsubscribe = f.subscribeSettingsSaveError(() => { newNotifications += 1; });
    const second = f.saveSettingsPatch({ appearance: b });
    const secondResult = assert.rejects(second, /second failed/);
    assert.equal(f.store.getState().settings.appearance, b);
    assert.equal(f.writes.length, 1);
    if (firstSucceeds) firstWrite.resolve({ ok: true });
    else firstWrite.reject(new Error("first failed"));
    await firstResult;
    const secondWrite = await f.started(1);
    assert.equal(f.store.getState().settings.appearance, b);
    secondWrite.reject(new Error("second failed"));
    await secondResult;
    assert.equal(f.store.getState().settings.appearance, firstSucceeds ? a : f.initial.appearance);
    assert.equal(oldNotifications, 0);
    assert.equal(newNotifications, 1);
    assert.equal(f.getSettingsSaveError(), true);
    unsubscribe();
  });
}

test("pending snapshots coalesce and a failed chain never becomes a later baseline", async () => {
  const f = fixture();
  const first = f.saveSettingsPatch({ appearance: { ...f.initial.appearance, light: { accent: "#111111" } } });
  const rejected = assert.rejects(first, /first failed/);
  const firstWrite = await f.started(0);
  const second = f.saveSettingsPatch({ fontScale: 1.4 });
  const third = f.saveSettingsPatch({ appearance: { ...f.initial.appearance, light: { accent: "#333333" } } });
  const lastRejected = assert.rejects(third, /last failed/);
  firstWrite.reject(new Error("first failed"));
  await rejected;
  await second;
  const lastWrite = await f.started(1);
  assert.equal(lastWrite.settings.fontScale, 1.4);
  assert.equal(lastWrite.settings.appearance.light.accent, "#333333");
  lastWrite.reject(new Error("last failed"));
  await lastRejected;
  assert.deepEqual(f.store.getState().settings, f.initial);
  const retry = f.saveSettingsPatch({ fontScale: 1.3 });
  const retryWrite = await f.started(2);
  assert.equal(retryWrite.settings.appearance, f.initial.appearance);
  retryWrite.resolve({ ok: true });
  await retry;
  assert.equal(f.getSettingsSaveError(), false);
});

test("external changes supersede local values without being reverted on failure", async () => {
  const f = fixture();
  const first = f.saveSettingsPatch({ theme: "light" });
  const rejected = assert.rejects(first, /offline/);
  const write = await f.started(0);
  f.store.setState({ settings: { ...f.store.getState().settings, theme: "plugin:external" } });
  write.reject(new Error("offline"));
  await rejected;
  assert.equal(f.store.getState().settings.theme, "plugin:external");
});

test("API normalization cannot mutate optimistic settings or defeat rollback", async () => {
  const f = fixture((settings) => {
    settings.networkProxy = { ...settings.networkProxy };
  });
  const proxy = { mode: "system" };
  const save = f.saveSettingsPatch({ networkProxy: proxy });
  const rejected = assert.rejects(save, /offline/);
  const write = await f.started(0);
  assert.equal(f.store.getState().settings.networkProxy, proxy);
  assert.notEqual(write.settings.networkProxy, proxy);
  write.reject(new Error("offline"));
  await rejected;
  assert.equal(f.store.getState().settings.networkProxy, undefined);
});

const phrases = [
  { id: "b", title: "第二条", body: "  保留空格\n与换行  " },
  { id: "a", title: "第一条", body: "正文" },
];

test("短语只写自身字段，写入确认后再更新，失败不算保存成功", async () => {
  const f = fixture();
  const saving = f.saveQuickPhrases(phrases);
  const write = await f.started(0);
  assert.deepEqual(write.settings, { quickPhrases: phrases });
  assert.equal(f.store.getState().settings.quickPhrases, undefined);
  const other = f.saveSettingsPatch({ theme: "light" });
  write.resolve({ ok: true });
  await saving;
  const next = await f.started(1);
  assert.deepEqual(next.settings.quickPhrases, phrases);
  assert.equal(next.settings.theme, "light");
  next.resolve({ ok: true });
  await other;
  const failed = assert.rejects(f.saveQuickPhrases([]), /offline/);
  (await f.started(2)).reject(new Error("offline"));
  await failed;
  assert.deepEqual(f.store.getState().settings.quickPhrases, phrases);
});

test("快捷短语按序迁移，失败保留旧值，数据库已有空列表时不导回", async () => {
  const source = await readFile(new URL("../src/lib/quick-phrases.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const storage = new Map([["pi.desktop.quickPhrases", JSON.stringify(phrases)]]);
  new Function("exports", "localStorage", code)(exports, { getItem: key => storage.get(key) ?? null, removeItem: key => storage.delete(key) });
  const warnings = [], writes = [];
  const migrate = (settings, save = async patch => writes.push(patch)) => exports.migrateQuickPhrases(settings, save, key => warnings.push(key));
  await migrate({ quickPhrases: [] });
  assert.equal(writes.length, 0);
  assert.equal(storage.size, 1);
  const fallback = await migrate({}, async () => { throw new Error("offline"); });
  assert.deepEqual(fallback.quickPhrases, phrases);
  assert.equal(storage.size, 1);
  assert.deepEqual(warnings, ["settings.quickPhraseMigrationFailed"]);
  const restored = await migrate({ theme: "light" });
  assert.deepEqual(writes, [{ quickPhrases: phrases }]);
  assert.deepEqual(restored, { theme: "light", quickPhrases: phrases });
  assert.equal(storage.size, 0);
  storage.set("pi.desktop.quickPhrases", "not-json");
  await migrate({});
  assert.equal(writes.length, 1);
  assert.equal(storage.size, 1);
  assert.equal(warnings.at(-1), "settings.quickPhraseReadFailed");
});
