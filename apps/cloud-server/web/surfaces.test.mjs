import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HostProcess } from '../../../packages/host-runtime/dist/index.js';
import { IPC } from '../../../packages/shared/dist/index.js';
import { surfaceIpc } from './surfaces.mjs';

const c = IPC.invoke;
test('云端首次建项目、激活、编辑并移除；目录不得越出实例', async t => {
  const root = await realpath(await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'cloud-project-')));
  const folder = join(root, 'projects', '项目');
  const dataDir = join(root, 'home', '.pi-desktop');
  await Promise.all([folder, dataDir].map(path => mkdir(path, { recursive: true })));
  const host = new HostProcess({
    binaryPath: process.env.PI_HOST_CORE_BIN ?? resolve(import.meta.dirname, '../../../target/release/pi-desktop-host-core'),
    dataDir, onStderr: () => {}, env: {
      HOME: join(root, 'home'), PI_DESKTOP_PLUGIN_MARKET_URL: pathToFileURL(join(root, 'absent.json')).href,
      PI_DESKTOP_ELECTRON_PID: undefined, PI_DESKTOP_AGENTS_DIR: undefined, PI_DESKTOP_BUILTIN_PLUGINS_DIR: undefined,
      PI_DESKTOP_REOPEN_DB: undefined, CK_CLOUD_SECRET: undefined, PI_SCRATCH_DIR: undefined,
    },
  });
  t.after(async () => {
    try { await host.dispose(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  await host.handshake();
  const ipc = surfaceIpc({ host, root });
  const link = join(root, 'outside');
  await symlink(process.env.PI_SCRATCH_DIR, link);
  const file = join(root, 'file');
  await writeFile(file, '');
  for (const path of [root, link, file]) {
    await assert.rejects(ipc[c.projectGroupCreate]({ name: '无效', folders: [path] }), /目录/);
  }
  const { group } = await ipc[c.projectGroupCreate]({ name: ' 新项目 ', folders: [folder, folder] });
  assert.equal(group.name, '新项目');
  assert.equal(group.roots.length, 1);
  const path = group.projectKey ?? group.primaryPath;
  const { workspace } = await host.call('workspace.set', { path });
  assert.equal(workspace.path, folder);
  const groupId = group.id;
  await ipc[c.projectGroupUpdate]({ groupId, name: '工作', folders: [folder], primary: folder, instructions: '项目约定' });
  assert.equal((await ipc[c.projectGroupInstructionsGet]({ groupId })).content, '项目约定');
  assert.equal((await ipc[c.projectRemove]({ path, deleteGroup: true })).removed, true);
  assert.equal((await host.call('workspace.get')).workspace, null);
  assert.equal(await realpath(folder), folder);
});
