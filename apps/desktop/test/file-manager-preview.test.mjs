import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import plugin from '../resources/plugins/pi.file-manager/main.js';

test('文件管理器按实际格式限制预览，只传请求的分片，拒绝混读变更后的文件', async t => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'fm-preview-'));
  const workspace = { path: root, name: 'preview', roots: [{ path: root, primary: true }] };
  globalThis.pi = {
    workspace: { get: async () => workspace }, fs: {},
    plugin: { getDataPath: async () => root, getSettings: async () => ({}), setSettings: async () => {} },
  };
  t.after(async () => {
    await plugin.onUnload();
    delete globalThis.pi;
    await rm(root, { recursive: true, force: true });
  });
  await plugin.onLoad();
  for (const [ext, mib, kind] of [['txt', 5, 'text'], ['PNG', 20, 'image'], ['pdf', 50, 'pdf'],
    ['WAV', 200, 'media'], ['mp4', 200, 'media'], ['xlsx', 8, 'sheet'], ['xls', 8, 'sheet'],
    ['xlsm', 8, 'sheet'], ['docx', 50, 'word'], ['pptx', 50, 'slides']]) {
    const path = `测试.${ext}`;
    const file = join(root, path);
    const size = mib * 1024 ** 2;
    await writeFile(file, kind === 'text' ? Buffer.alloc(size, 65) : 'ABC');
    await truncate(file, size);
    const read = () => plugin.onPanelInvoke('fm.read', { path, workspacePath: root });
    const result = await read();
    assert.equal(result.kind, kind === 'text' ? 'text' : 'asset', path);
    const range = (start, end) => plugin.onPanelInvoke('fm.previewRange', {
      workspacePath: root, path, size, mtimeMs: result.mtimeMs, start, end,
    });
    if (kind === 'text') {
      assert.equal(result.text.length, size);
    } else {
      assert.equal(result.preview.kind, kind);
      assert.equal((await range(0, 3)).data, 'QUJD');
      assert.equal((await range(size - 1, size)).data, 'AA==');
      assert.equal((await range(0, 2 * 1024 ** 2 + 1)).ok, false);
    }
    await truncate(file, size + 1);
    const large = await read();
    assert.equal(large.kind, 'tooLarge', path);
    assert.equal(large.limit, size);
    if (kind !== 'text') assert.equal((await range(0, 1)).code, 'CONFLICT');
  }
});
