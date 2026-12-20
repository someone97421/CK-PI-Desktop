import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseUserModeDocument } from "@pi-desktop/agent-runtime";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService, readUserModeDocuments } = await import("../electron/main/runtime/mode-catalog.ts");
const { createModeSkillRuntime } = await import("../electron/main/runtime/mode-skills.ts");

async function fixture(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), "mode-skills-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = join(dir, mode === "ptc" ? mode : "folder");
  const source = `name: ${mode}\npermission: agent\npromptFile: prompt.md\ndisabledSkills: [hidden]\n`;
  const manifest = text => writeFile(join(folder, "mode.yaml"), text);
  await mkdir(join(folder, "skills", "Check It"), { recursive: true });
  await manifest(source);
  await writeFile(join(folder, "prompt.md"), "Fixture");
  await writeFile(join(folder, "skills", "Check It", "SKILL.md"), "---\nname: Check\n---\nBody");
  await writeFile(join(folder, "skills", "hidden.md"), "Hidden");
  const state = { run: null };
  const host = { call: async (method, params) => {
    if (method === "session.get") return { session: { mode } };
    assert.equal(method, "modes.get");
    assert.deepEqual(params, { sessionId: "saved", includePtcSnapshot: true });
    return state;
  } };
  const runtime = createModeSkillRuntime({ catalog: createModeCatalogService({ dir }), getHost: () => host });
  return { dir, folder, state, runtime, source, manifest };
}

test("模式名可以不同于目录名，加载时重新核对模式和停用列表", async t => {
  const { runtime, manifest, source } = await fixture(t, "review");
  const id = "mode:review/check-it";
  assert.deepEqual(await runtime.catalog("review"), [{ id, name: "Check" }]);
  assert.equal((await runtime.loadForSession(id, "saved")).body, "Body");
  assert.equal(await runtime.loadForSession("plugin/check-it", "saved"), null);
  await assert.rejects(runtime.loadForSession("mode:other/check-it", "saved"), { errorCode: "MODE_SKILL_MODE_MISMATCH" });
  await manifest(source.replace("hidden", "check-it"));
  await assert.rejects(runtime.loadForSession(id, "saved"), { errorCode: "MODE_SKILL_DISABLED" });
});

test("旧 PTC 只接受唯一匹配快照的模式包，不借用内置覆盖的技能", async t => {
  const { dir, folder, state, runtime, source, manifest } = await fixture(t, "ptc");
  const [doc] = await readUserModeDocuments(dir);
  const parsed = parseUserModeDocument(doc, { source: "user", fallbackName: "ptc" });
  assert.ok(parsed.ok, JSON.stringify(parsed.errors));
  state.ptcSnapshot = JSON.parse(JSON.stringify(parsed.definition));
  const list = () => runtime.catalog("ptc", "saved");
  const visible = [{ id: "mode:ptc/check-it", name: "Check" }];
  assert.deepEqual(await list(), visible);
  await cp(folder, join(dir, "duplicate"), { recursive: true });
  assert.deepEqual(await list(), []);
  await rm(join(dir, "duplicate"), { recursive: true });
  await manifest(source.replace("hidden", "check-it"));
  assert.deepEqual(await list(), []);
  await manifest(`builtinOverride: ptc\n${source}`);
  await assert.rejects(runtime.loadForSession(visible[0].id, "saved"), { errorCode: "MODE_SKILL_NOT_FOUND" });
  delete state.ptcSnapshot;
  assert.deepEqual(await list(), visible);
});

test("模式包按实际目录编辑清单，保留引用文件，不与旧格式抢占同一目录", async t => {
  const { dir, folder, source } = await fixture(t, "review");
  const catalog = createModeCatalogService({ dir });
  assert.equal((await catalog.read("review")).filePath, join(folder, "mode.yaml"));
  assert.equal((await catalog.validate("folder", "---\nname: folder\n---\nTest")).ok, false);
  const edited = source.replace("hidden", "check-it");
  await catalog.write("review", edited);
  assert.equal((await catalog.read("review")).source, edited);
  await assert.rejects(readFile(join(folder, "mode.md")), { code: "ENOENT" });
  await catalog.remove("review");
  assert.equal(await catalog.definition("review"), undefined);
  assert.equal(await readFile(join(folder, "skills", "hidden.md"), "utf8"), "Hidden");
  assert.equal(await readFile(join(folder, "prompt.md"), "utf8"), "Fixture");
});
