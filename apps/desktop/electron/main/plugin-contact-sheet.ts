import { nativeImage } from "electron";

type Thumbnail = { mimeType: string; data: string };
const SIDE = 400;
const HEADER = 48;
const DIGITS = [
  "010110010010111", "111001111100111", "111001111001111",
  "101101111001001", "111100111001111", "111100111101111",
];

// 压缩体积不能代表解码开销；先读 PNG、JPEG 和 WebP 的尺寸字段。
function checkDimensions(bytes: Buffer) {
  function check(w: number, h: number) {
    if (!w || !h || Math.max(w, h) > 2048) throw new Error("缩略图尺寸超限或无效");
  }
  if (bytes.readUInt32BE() === 0x89504e47) return check(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  if (bytes.readUInt16BE() === 0xffd8) {
    for (let p = 2; bytes[p] === 0xff;) {
      while (bytes[p] === 0xff) p++;
      const marker = bytes[p++];
      if (marker >= 0xc0 && marker <= 0xc3) return check(bytes.readUInt16BE(p + 5), bytes.readUInt16BE(p + 3));
      const length = bytes.readUInt16BE(p);
      if (length < 2) break;
      p += length;
    }
    throw new Error("无法读取 JPEG 尺寸");
  }
  if (bytes.toString("latin1", 8, 12) === "WEBP") {
    switch (bytes.toString("latin1", 12, 16)) {
      case "VP8 ": return check(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
      case "VP8L": return check((bytes.readUInt16LE(21) & 0x3fff) + 1, ((bytes.readUInt32LE(21) >>> 14) & 0x3fff) + 1);
      case "VP8X": return check(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
    }
  }
}

export function createPluginContactSheet(images: readonly Thumbnail[]): Thumbnail {
  if (!images.length || images.length > DIGITS.length) throw new RangeError("联系表需要 1–6 张缩略图");
  const columns = Math.ceil(Math.sqrt(images.length));
  const width = columns * SIDE;
  const height = Math.ceil(images.length / columns) * (SIDE + HEADER);
  const sheet = Buffer.alloc(width * height * 4, Buffer.from([32, 32, 32, 255]));
  const offset = (x: number, y: number) => (y * width + x) * 4;

  images.forEach(({ data }, index) => {
    if (data.length > 4 * 1024 * 1024) throw new Error("缩略图数据过大");
    const bytes = Buffer.from(data, "base64");
    checkDimensions(bytes);
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) throw new Error("无法解码缩略图");
    const size = image.getSize();
    const scale = (SIDE - 16) / Math.max(size.width, size.height);
    const w = Math.max(1, Math.round(size.width * scale));
    const h = Math.max(1, Math.round(size.height * scale));
    const bitmap = image.resize({ width: w, height: h }).toBitmap();
    if (bitmap.length !== w * h * 4) throw new Error("缩略图缩放失败");
    const left = (index % columns) * SIDE;
    const top = Math.floor(index / columns) * (SIDE + HEADER);
    const x = left + Math.floor((SIDE - w) / 2);
    const y = top + HEADER + Math.floor((SIDE - h) / 2);
    for (let row = 0; row < h; row++) {
      bitmap.copy(sheet, offset(x, y + row), row * w * 4, (row + 1) * w * 4);
    }
    // 3×5 点阵放大七倍，编号独占顶栏，不遮挡图片。
    for (const [i, bit] of [...DIGITS[index]].entries()) {
      if (bit === "0") continue;
      for (let dy = 0; dy < 7; dy++) {
        const start = offset(left + SIDE / 2 - 10 + (i % 3) * 7, top + 7 + Math.floor(i / 3) * 7 + dy);
        sheet.fill(255, start, start + 7 * 4);
      }
    }
  });
  const png = nativeImage.createFromBitmap(sheet, { width, height }).toPNG();
  if (!png.length) throw new Error("联系表编码失败");
  return { mimeType: "image/png", data: png.toString("base64") };
}
