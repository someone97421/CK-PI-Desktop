import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../electron/main/plugin-contact-sheet.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});

function fixture() {
  const sizes = [];
  let pixel;
  const nativeImage = {
    createFromBuffer([id]) {
      return {
        isEmpty: () => !id,
        getSize: () => id % 2 ? { width: 800, height: 400 } : { width: 100, height: 200 },
        resize({ width, height }) {
          sizes.push([width, height]);
          return { toBitmap: () => Buffer.alloc(width * height * 4, id) };
        },
      };
    },
    createFromBitmap(buffer, { width, height }) {
      assert.equal(buffer.length, width * height * 4);
      pixel = (x, y) => buffer[(x + y * width) * 4];
      return { toPNG: () => Buffer.from("mock") };
    },
  };
  const exports = {};
  new Function("exports", "require", outputText)(exports, () => ({ nativeImage }));
  return { create: exports.createPluginContactSheet, sizes, pixel: (x, y) => pixel(x, y) };
}

const thumb = id => ({ mimeType: "image/png", data: Buffer.from([id, 0, 0, 0]).toString("base64") });

test("六格按输入顺序等比居中，编号独立且互异", () => {
  const { create, sizes, pixel } = fixture();
  assert.deepEqual(create([1, 2, 3, 4, 5, 6].map(thumb)), { mimeType: "image/png", data: "bW9jaw==" });
  const labels = new Set();
  for (let i = 0; i < 6; i++) {
    const x = i % 3 * 400 + 200;
    const y = Math.floor(i / 3) * 448;
    assert.deepEqual(sizes[i], i % 2 ? [192, 384] : [384, 192]);
    assert.equal(pixel(x, y + 248), i + 1);
    assert.equal(pixel(x - 150, y + 248), i % 2 ? 32 : i + 1);
    assert.equal(pixel(x, y + 98), i % 2 ? i + 1 : 32);
    const label = Array.from({ length: 15 }, (_, k) => pixel(x - 10 + k % 3 * 7, y + 7 + Math.floor(k / 3) * 7));
    assert.ok(label.includes(255));
    labels.add(label.join());
  }
  assert.equal(labels.size, 6);
});

test("数量、解码或尺寸异常时抛错，不返回残缺联系表", () => {
  const { create } = fixture();
  assert.throws(() => create([]), RangeError);
  assert.throws(() => create(Array(7).fill(thumb(1))), RangeError);
  assert.throws(() => create([thumb(1), thumb(0)]), /解码/);
  const header = Buffer.alloc(24);
  header.writeUInt32BE(0x89504e47);
  header.writeUInt32BE(32000, 16);
  header.writeUInt32BE(32000, 20);
  assert.throws(() => create([{ mimeType: "image/png", data: header.toString("base64") }]), /尺寸/);
});
