import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { legacyPtcResources } = await import("../electron/main/runtime/legacy-ptc.ts");

test("退役模式不能读取、校验或覆盖技能包，内置 PTC 不携带自定义快照", async () => {
  const catalog = createModeCatalogService();
  assert.equal(await catalog.snapshotFor("ptc"), undefined);
  await assert.rejects(catalog.snapshotFor("review"), { errorCode: "MODE_NOT_FOUND" });
  await assert.rejects(catalog.read("review"), { errorCode: "MODE_NOT_FOUND" });
  await assert.rejects(catalog.validate("review", "name: review"), { errorCode: "MODES_RETIRED" });
  await assert.rejects(catalog.writeBundle("ptc", { source: "name: ptc" }), { errorCode: "MODES_RETIRED" });
  assert.equal((await catalog.read("ptc")).builtin, true);
});

test("旧 PTC 只返回 Host 保存的快照，不再解析磁盘技能包", async () => {
  const state = { run: null };
  const host = { call: async (method, params) => {
    assert.equal(method, "modes.get");
    assert.deepEqual(params, { sessionId: "saved", includePtcSnapshot: true });
    return state;
  } };
  const read = () => legacyPtcResources(host, "ptc", "saved");
  assert.equal(await read(), undefined);
  state.ptcSnapshot = { id: "ptc", source: "user", stages: [], bundle: { disabledSkills: ["hidden"] } };
  assert.deepEqual(await read(), { run: null, ptcSnapshot: state.ptcSnapshot });
  assert.equal(await legacyPtcResources(host, "agent", "saved"), undefined);
  state.ptcSnapshot.id = "review";
  await assert.rejects(read(), { errorCode: "MODE_SNAPSHOT_INVALID" });
});
