import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { staticOfficePackage } from './office-package.ts';

const prepare = (bytes, slides = false) => staticOfficePackage(bytes, slides, true, new AbortController().signal);

test('仅保留当前类型的静态预览部件，跳过宏、嵌入对象和 HTML', async () => {
  const word = strToU8('<document>只读</document>');
  const slides = strToU8('<presentation/>');
  const zip = zipSync({
    'word/document.xml': word, 'word/vbaProject.bin': word, 'word/afchunk.html': word,
    'ppt/presentation.xml': slides, 'ppt/embeddings/video.mp4': slides, 'ppt/media/image.png': slides,
  });
  assert.deepEqual(unzipSync(await prepare(zip)), { 'word/document.xml': word });
  assert.deepEqual(unzipSync(await prepare(zip, true)), { 'ppt/presentation.xml': slides, 'ppt/media/image.png': slides });
});

test('拒绝实体、目录穿越、类型不符和已取消的请求', async () => {
  const word = strToU8('<document/>');
  const zip = zipSync({ 'word/document.xml': word });
  await assert.rejects(prepare(zipSync({ 'word/document.xml': strToU8('<!DOCTYPE doc><doc/>') })), /Invalid Office XML/);
  await assert.rejects(prepare(zipSync({ 'word/document.xml': word, 'word/../bad.xml': word })), /无效|不是有效/);
  await assert.rejects(prepare(zip, true), /无效|不是有效/);
  await assert.rejects(staticOfficePackage(zip, false, false, AbortSignal.abort()), { name: 'AbortError' });
});

test('实际流式解压量超限即终止，即使 ZIP 头声明尺寸很小', async () => {
  const zip = zipSync({ 'word/document.xml': new Uint8Array((32 << 20) + 1) }, { level: 1 });
  new DataView(zip.buffer).setUint32(22, 1, true);
  await assert.rejects(prepare(zip), /解压后过大/);
});
