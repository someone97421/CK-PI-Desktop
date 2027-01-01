import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { IPC } from '../../../packages/shared/dist/index.js';
import { createFiles } from './index.mjs';

const { invoke: ipc } = IPC;
const sessionId = randomUUID();
async function fixture(t) {
  const base = await realpath(await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'cloud-files-')));
  t.after(() => rm(base, { force: true, recursive: true }));
  const root = join(base, 'instance');
  const projectPath = join(root, 'workspace');
  const dataDir = join(root, 'data');
  await mkdir(projectPath, { recursive: true });
  await mkdir(dataDir);
  const host = { async call(method, input) {
    if (method === 'workspace.get') return { workspace: { path: projectPath } };
    if (method === 'session.get') return { session: input.id === sessionId ? { projectPath } : null };
    throw new Error(method);
  } };
  return { ...createFiles({ host, root, dataDir }), base, root, dataDir, projectPath };
}

test('文件浏览、检索、引用补全和远控下载共用工作区', async t => {
  const { projectPath, invoke, rendererFile } = await fixture(t);
  const path = '笔记.md';
  await writeFile(join(projectPath, path), '你好');
  assert.equal((await invoke(ipc.fsList, [{ sessionId }])).entries[0].name, path);
  for (const key of [ipc.fsIndex, ipc.fsSearch]) {
    const { entries } = await invoke(key, [{ sessionId, query: '笔记' }]);
    assert.equal(entries[0].path, path);
  }
  assert.equal((await invoke(ipc.fsRead, [{ path }])).content, '你好');
  assert.equal((await invoke(ipc.fsResolveRef, [{ ref: path }])).match.absolutePath, join(projectPath, path));
  assert.deepEqual(await rendererFile({ path, sessionId }), {
    path: join(projectPath, path), name: path, body: Buffer.from('你好').toString('base64'),
  });
  assert.equal(await invoke('unknown', []), undefined);
});

test('上传脱离暂存文件，图片按视觉能力传引用或补充路径，草稿接受粘贴', async t => {
  const { root, invoke, rendererUpload, rendererFile, prepareAttachments } = await fixture(t);
  const path = join(root, 'staged');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
  await writeFile(path, Buffer.from(data, 'base64'));
  const files = [{ name: '图.png', mimeType: 'image/png', path }];
  const { files: attachments } = await rendererUpload({ sessionId, files });
  await rm(path);
  const input = { sessionId, content: '看图', attachments };
  const vision = await prepareAttachments({ ...input, capabilities: { supportsVision: true } });
  const { ref } = vision.messages[0];
  assert.match(ref, /^attachments\/[0-9a-f]{64}$/);
  assert.equal(vision.attachments[0].mediaRef.ref, ref);
  assert.equal((await rendererFile({ path: ref })).body, data);
  assert.equal((await invoke(ipc.fsReadImageDataUrl, [{ ref, mimeType: 'image/png' }])).dataUrl, `data:image/png;base64,${data}`);
  const text = await prepareAttachments({ ...input, capabilities: {} });
  assert.equal(text.attachments.length, 0);
  assert.ok(text.content.includes(attachments[0].path));
  const draftId = randomUUID();
  const pasted = await invoke(ipc.composerPasteFiles, [{ draftId, files: [{ name: 'a.txt', data: 'YQ==' }] }]);
  assert.ok(pasted.files[0].path.includes(draftId));
  assert.equal(await readFile(pasted.files[0].path, 'utf8'), 'a');
});

test('拒绝跨实例的工作区、链接、暂存文件及附件存储', async t => {
  const { base, projectPath, dataDir, invoke, rendererFile, rendererUpload, prepareAttachments } = await fixture(t);
  const outside = join(base, 'outside');
  const path = join(projectPath, 'link');
  await writeFile(outside, 'private');
  await symlink(outside, path);
  await assert.rejects(invoke(ipc.fsList, [{ temporaryWorkspacePath: base }]));
  await assert.rejects(invoke(ipc.fsRead, [{ path }]));
  await assert.rejects(rendererFile({ path }));
  const files = [{ path, kind: 'file', name: 'file' }];
  await assert.rejects(rendererUpload({ sessionId, files }));
  await assert.rejects(prepareAttachments({ sessionId, attachments: files, content: '', capabilities: {} }));
  await symlink(base, join(dataDir, 'scratch'));
  await assert.rejects(invoke(ipc.composerPasteFiles, [{ sessionId, files: [{ data: 'YQ==' }] }]));
});
