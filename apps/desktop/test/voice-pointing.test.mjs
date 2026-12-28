import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shared from "../electron/shared/voice-pointing.ts";

const bounds = { width: 1920, height: 1080 };
const pointer = { displayId: 1, x: 600, y: 500 };
const first = shared.followCursor(pointer, bounds);

test("死区内不移动，越界仅跟随单轴，换屏重置，边缘不溢出", () => {
  const follow = patch => shared.followCursor({ ...pointer, ...patch }, bounds, first);
  assert.deepEqual(follow({ x: 760, y: 340 }), first);
  assert.deepEqual(follow({ x: 780 }), { ...first, x: first.x + 20 });
  assert.deepEqual(follow({ displayId: 2, x: 720 }), { ...first, displayId: 2, x: 400 });
  assert.deepEqual(follow({ x: 1919, y: 0 }), { ...first, x: 1280, y: 0 });
});

const source = await readFile(new URL("../src/features/chat/composer/voice-pointing.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

// 只记录绘制结果，不依赖真实屏幕、麦克风或系统授权。
function recording() {
  const labels = [], pages = [];
  const curves = [], clips = [], arcs = [];
  let cursor = pointer;
  class Canvas {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() {
      return {
        canvas: this, getImageData: () => ({ data: new Uint8ClampedArray(400) }),
        beginPath() {}, moveTo() {}, stroke() {}, drawImage() {}, save() {}, restore() {},
        quadraticCurveTo: (...args) => curves.push(args), clip: rule => clips.push(rule), arc: (...args) => arcs.push(args),
        fillRect() {}, strokeRect() {}, translate() {}, rect() {}, measureText: () => ({ width: 16 }),
        fillText: text => labels.push(text),
      };
    }
    async convertToBlob({ type }) {
      pages.push([this.width, this.height]);
      return new Blob(["webp"], { type });
    }
  }
  const exports = {};
  runInNewContext(compiled, {
    exports, require: () => shared, Blob, File, OffscreenCanvas: Canvas, window: { setTimeout, clearTimeout },
    createImageBitmap: async () => ({ close() {} }),
  });
  const bridge = {
    cursor: async () => cursor,
    frame: async previous => ({ cursor, region: first, crop: new Uint8Array(), overview: previous ? undefined : new Uint8Array() }),
  };
  const recorder = exports.capturePointing(bridge, assert.fail);
  const tick = async (ms, x = 600) => {
    cursor = { ...pointer, x };
    recorder.tick(ms);
    await new Promise(setImmediate);
  };
  return { recorder, tick, labels, pages, curves, clips, arcs };
}

test("指引轨迹使用平滑曲线，定位中心避让且四段圆弧对准实际落点", async () => {
  const { recorder, tick, curves, clips, arcs } = recording();
  await tick(20);
  await tick(40, 640);
  await tick(60, 680);
  await recorder.finish();
  assert.ok(curves.length > 0);
  assert.ok(clips.includes("evenodd"));
  const ring = arcs.slice(-4);
  assert.equal(ring.length, 4);
  for (const [x, y, radius, start, end] of ring) {
    assert.deepEqual([x, y, radius], [200, 160, 12]);
    assert.ok(end - start < Math.PI / 2);
  }
});

test("静止、轻微抖动或单次跳点不截屏、不编码，也不误报失败", async () => {
  const { recorder, tick, pages } = recording();
  await tick(20);
  await tick(500, 608);
  await tick(520, 592);
  await tick(540, 700);
  await tick(560);
  await tick(2000);
  assert.equal(recorder.started, false);
  const result = await recorder.finish();
  assert.equal(result.failed, false);
  assert.equal(result.files.length, 0);
  assert.deepEqual(pages, []);
});

test("慢移相对起点累计，连续两次越界才截屏", async () => {
  const { recorder, tick } = recording();
  for (let i = 0; i <= 9; i++) await tick(20 * (i + 1), 600 + i);
  assert.equal(recorder.started, false);
  await tick(220, 610);
  assert.equal(recorder.started, true);
  assert.equal((await recorder.finish()).files.length, 1);
});

test("合并静帧时间段，但保留半秒内回到原点的轨迹", async () => {
  const { recorder, tick, labels } = recording();
  await tick(20, 580);
  await tick(40, 590);
  await tick(60);
  await tick(560);
  await tick(1060);
  await tick(1560);
  await tick(1680, 710);
  await tick(2060);
  const result = await recorder.finish();
  assert.equal(result.failed, false);
  assert.equal(result.files[0].type, "image/webp");
  assert.deepEqual(labels, ["MAP  0.1s", "0.1s", "0.6s", "1.1s–1.6s", "2.1s"]);
});

test("定位图占一格，满 10×6 后另起一页，停止时保留在途帧", async () => {
  const { recorder, tick, pages } = recording();
  await tick(20, 580);
  await tick(40, 590);
  for (let i = 0; i < 59; i++) await tick(60 + i * 500, i % 2 ? 700 : 600);
  recorder.tick(29560);
  assert.equal((await recorder.finish()).files.length, 2);
  assert.deepEqual(pages, [[3200, 1920], [320, 320]]);
});
