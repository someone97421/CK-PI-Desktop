// 密码与设备记录的定向回归；不创建监听或访问实际用户数据。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { DeviceStore, SESSION_TTL_MS } = require("../server/auth.cjs");
assert.ok(process.env.PI_SCRATCH_DIR, "PI_SCRATCH_DIR 必须设置");
const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "lan-auth-test-"));
const file = join(directory, "remote-access.json");
let now = Date.now();
try {
  let store = new DeviceStore({ file, now: () => now });
  assert.equal(store.username, "admin");
  assert.equal(await store.verify("admin", "test-only-password"), false);
  await assert.rejects(store.setPassword("short"));
  await store.setPassword("test-only-password");
  assert.equal(await store.verify("admin", "incorrect-test-password"), false);
  assert.equal(await store.verify("admin", "test-only-password"), true);
  const first = store.add({ name: "测试手机", remoteAddress: "192.168.1.2" });
  assert.equal(first.ok, true);
  const persisted = readFileSync(file, "utf8");
  assert.ok(!persisted.includes("test-only-password"));
  assert.ok(!persisted.includes(first.token));
  const legacy = JSON.parse(persisted);
  delete legacy.password.username;
  writeFileSync(file, JSON.stringify(legacy));
  store = new DeviceStore({ file, now: () => now });
  assert.equal(store.username, "admin");
  assert.equal(await store.verify("admin", "test-only-password"), true);
  assert.equal(await store.verify(undefined, "test-only-password"), false);
  assert.equal(await store.verify("other", "test-only-password"), false);
  assert.equal(store.authorize(first.token).id, first.device.id);
  assert.equal(store.list()[0].remoteAddress, "192.168.1.2");
  store.revoke(first.device.id);
  assert.equal(new DeviceStore({ file }).authorize(first.token), null);
  const second = store.add({ name: "另一台测试手机" });
  await store.setPassword("changed-test-password", "operator");
  assert.equal(store.authorize(second.token), null);
  store = new DeviceStore({ file, now: () => now });
  assert.equal(store.username, "operator");
  assert.equal(store.authorize(second.token), null);
  assert.equal(await store.verify("admin", "changed-test-password"), false);
  assert.equal(await store.verify("operator", "test-only-password"), false);
  assert.equal(await store.verify("operator", "changed-test-password"), true);
  const third = store.add({ name: "到期测试" });
  now += SESSION_TTL_MS + 1;
  assert.equal(store.authorize(third.token), null);
  assert.equal(store.list().length, 0);
  const fourth = store.add({ name: "全部撤销测试" });
  store.revokeAll();
  assert.equal(new DeviceStore({ file, now: () => now }).authorize(fourth.token), null);
  for (const contents of [
    Buffer.alloc(557), persisted.slice(0, -1), "null",
    Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from(`",${persisted.slice(1)}`)]),
    JSON.stringify({ ...legacy, devices: [null] }),
  ]) {
    writeFileSync(file, contents);
    store = new DeviceStore({ file });
    assert.throws(() => readFileSync(file), { code: "ENOENT" });
    assert.equal(store.passwordConfigured, false);
    assert.equal(store.size, 0);
  }
  await store.setPassword("new-test-password", "new-user");
  store = new DeviceStore({ file });
  assert.equal(await store.verify("new-user", "new-test-password"), true);
  assert.equal(store.authorize(first.token), null);
  const newer = JSON.stringify({ ...legacy, version: 2 });
  writeFileSync(file, newer);
  assert.throws(() => new DeviceStore({ file }), { code: "AUTH_FILE_VERSION" });
  assert.equal(readFileSync(file, "utf8"), newer);
  assert.throws(() => new DeviceStore({ file: directory }), { code: "AUTH_FILE_UNREADABLE" });
  console.log("认证持久化、设备撤销与过期、坏文件重置和版本识别回归通过。未启动监听。");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
