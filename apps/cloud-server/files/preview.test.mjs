import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { previewLimit } from '../../../packages/document-preview/core.ts';
import { join } from 'node:path';
import test from 'node:test';
import { files } from '../../../docker/agent/cloud-overlay/files/service/files.mjs';
import { downloadUrl, previewUrl, readRange } from '../../../docker/agent/cloud-overlay/files/ui/transport.ts';

async function fixture(t, name, content) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cloud-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  await writeFile(path, content);
  const server = createServer((req, res) => files(req, res, []));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function current() {
    const response = await fetch(`${origin}/_cloud/files/list?path=${encodeURIComponent(dir)}`);
    const { entries } = await response.json();
    return origin + previewUrl(path, entries.find(entry => entry.name === name).version);
  }
  return { path, origin, current, url: await current() };
}

test('只按需取字节，主动内容不可内联，保留原下载', async t => {
  const { origin, path, url } = await fixture(t, '示例 & #.html', '<script>42</script>');
  const controller = new AbortController();
  const bytes = await readRange(url, 19, 8, 10, controller.signal);
  assert.equal(Buffer.from(bytes).toString(), '42');
  controller.abort();
  await assert.rejects(readRange(url, 19, 0, 1, controller.signal), { name: 'AbortError' });
  const response = await fetch(url, { headers: { Range: 'bytes=-2' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 17-18/19');
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('content-disposition'), 'attachment');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await response.text(), 't>');
  for (const range of ['', 'bytes=19-', 'bytes=-0', 'bytes=8-2', 'bytes=1-3,6-8']) {
    const invalid = await fetch(url, { headers: range ? { Range: range } : {} });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('content-range'), 'bytes */19');
  }
  const download = await fetch(origin + downloadUrl(path));
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal(await download.text(), '<script>42</script>');
  assert.equal((await fetch(origin + previewUrl('../relative', '0'))).status, 400);
});

test('媒体允许播放和拖动，替换文件后旧版本失效，超限不传输', async t => {
  const { path, url, current } = await fixture(t, '电影.MP4', 'abcdef');
  const media = await fetch(url);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('content-type'), 'video/mp4');
  assert.equal(media.headers.get('accept-ranges'), 'bytes');
  assert.equal(await media.text(), 'abcdef');
  const seek = await fetch(url, { headers: { Range: 'bytes=4-' } });
  assert.equal(seek.status, 206);
  assert.equal(await seek.text(), 'ef');
  await writeFile(path + '.tmp', '123456');
  await rename(path + '.tmp', path);
  assert.equal((await fetch(url)).status, 412);
  assert.equal(await (await fetch(await current())).text(), '123456');
  await truncate(path, 200 * 1024 ** 2 + 1);
  assert.equal((await fetch(await current(), { headers: { Range: 'bytes=0-1' } })).status, 413);
});

test('云端预览与前端上限一致：可读末字节，超出一字节拒绝', async t => {
  for (const [name, mib] of Object.entries({ 'a.txt': 5, 'b.JPG': 20, 'c.pdf': 50, 'd.wav': 200,
    'e.mp4': 200, 'f.xlsx': 8, 'g.xls': 8, 'h.xlsm': 8, 'i.docx': 50, 'j.pptx': 50 })) {
    const { path, current } = await fixture(t, name, '');
    const size = mib * 1024 ** 2;
    assert.equal(previewLimit(name), size, name);
    await truncate(path, size);
    const last = await readRange(await current(), size, size - 1, size, new AbortController().signal);
    assert.deepEqual([...last], [0], name);
    await truncate(path, size + 1);
    assert.equal((await fetch(await current(), { headers: { Range: 'bytes=0-0' } })).status, 413, name);
  }
});

test('退出时中断正在等待分片的 HTTP 连接', { timeout: 5000 }, async t => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const controller = new AbortController();
  const request = once(server, 'request');
  const pending = readRange(`http://127.0.0.1:${server.address().port}`, 10, 0, 10, controller.signal);
  const [, res] = await request;
  const closed = once(res, 'close');
  res.writeHead(206, { 'Content-Range': 'bytes 0-9/10' });
  res.write('1');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await closed;
  assert.equal(res.writableFinished, false);
});
