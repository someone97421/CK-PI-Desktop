import { regionSize, tileSize, type Cursor, type PointingBridge, type PointingFrame, type Region } from "../../../../electron/shared/voice-pointing";

type Sample = Cursor & { ms: number };
type Tile = { canvas: OffscreenCanvas; start: number; end: number; labelY: number; overview?: boolean };
type Context = OffscreenCanvasRenderingContext2D;
const pageSize = 60;
const background = "#10151c";

function context(width = tileSize, height = tileSize) {
  const ctx = new OffscreenCanvas(width, height).getContext("2d", { alpha: false, willReadFrequently: true });
  if (!ctx) throw new Error("无法创建指引画布");
  return ctx;
}

async function drawImage(ctx: Context, bytes: Uint8Array<ArrayBuffer>) {
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  try {
    ctx.drawImage(image, 0, 0, ctx.canvas.width, ctx.canvas.height);
  } finally {
    image.close();
  }
}

function outline(ctx: Context, color: string, width: number) {
  ctx.lineWidth = width + 2;
  ctx.strokeStyle = "white";
  ctx.stroke();
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
}

async function locator(bytes: Uint8Array<ArrayBuffer>, region: Region, ms: number): Promise<Tile> {
  const { width, height, x, y } = region;
  const scale = (tileSize - 32) / Math.max(width, height);
  const thumb = context(Math.round(width * scale), Math.round(height * scale));
  await drawImage(thumb, bytes);
  const ctx = context();
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, tileSize, tileSize);
  ctx.translate((tileSize - thumb.canvas.width) / 2, (tileSize - thumb.canvas.height) / 2 + 12);
  ctx.drawImage(thumb.canvas, 0, 0);
  ctx.beginPath();
  ctx.rect(x * scale, y * scale, Math.min(regionSize, width) * scale, Math.min(regionSize, height) * scale);
  outline(ctx, "#ff3020", 3);
  return { canvas: ctx.canvas, start: ms, end: ms, labelY: 4, overview: true };
}

function drawTrail(ctx: Context, region: Region, points: Sample[]) {
  const sx = tileSize / Math.min(region.width, regionSize);
  const sy = tileSize / Math.min(region.height, regionSize);
  const path = points.map(p => ({ x: (p.x - region.x) * sx, y: (p.y - region.y) * sy, ms: p.ms }));
  const { x, y, ms } = path[path.length - 1];
  const radius = 12;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (path.length > 1) {
    // 挖空定位区域，折返时经过目标的旧轨迹也不会盖住原图。
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, tileSize, tileSize);
    ctx.moveTo(x + radius + 2, y);
    ctx.arc(x, y, radius + 2, 0, Math.PI * 2);
    ctx.clip("evenodd");

    // 相邻中点连接二次曲线，先画整条底边，再按时间上色，避免每段接头出现白点。
    for (const border of [true, false]) {
      ctx.beginPath();
      let start = path[0];
      ctx.moveTo(start.x, start.y);
      for (let i = 1; i < path.length; i++) {
        const p = path[i], next = path[i + 1];
        const end = next ? { x: (p.x + next.x) / 2, y: (p.y + next.y) / 2, ms: p.ms } : p;
        if (!border) {
          ctx.beginPath();
          ctx.moveTo(start.x, start.y);
        }
        ctx.quadraticCurveTo(p.x, p.y, end.x, end.y);
        if (!border) {
          const age = (ms - p.ms) / 1000;
          ctx.globalAlpha = 0.9 - age * 0.65;
          ctx.strokeStyle = `rgb(250, ${Math.round(65 + age * 115)}, 35)`;
          ctx.lineWidth = 2;
          ctx.stroke();
        }
        start = end;
      }
      if (border) {
        ctx.globalAlpha = 0.45;
        ctx.strokeStyle = "white";
        ctx.lineWidth = 3.5;
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  ctx.beginPath();
  for (let i = 0; i < 4; i++) {
    const angle = i * Math.PI / 2 + 0.32;
    ctx.moveTo(x + radius * Math.cos(angle), y + radius * Math.sin(angle));
    ctx.arc(x, y, radius, angle, (i + 1) * Math.PI / 2 - 0.32);
  }
  outline(ctx, "#ed2945", 1.75);
  return y < 48 ? tileSize - 32 : 4;
}

// 比较加标记前的像素。允许少量噪声，但不能把小按钮的状态变化一起吞掉。
function unchanged(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 48 && ++changed > 48) return false;
  }
  return true;
}

function time(ms: number) {
  return (ms / 1000).toFixed(1) + "s";
}

async function encodePage(tiles: Tile[], index: number) {
  const columns = Math.min(tiles.length, Math.ceil(Math.sqrt(tiles.length * 10 / 6)));
  const rows = Math.ceil(tiles.length / columns);
  const ctx = context(columns * tileSize, rows * tileSize);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.font = "bold 19px monospace";
  tiles.forEach(({ canvas, start, end, overview, labelY }, i) => {
    const x = i % columns * tileSize, y = Math.floor(i / columns) * tileSize;
    ctx.drawImage(canvas, x, y);
    ctx.strokeStyle = "#778291";
    ctx.strokeRect(x + 0.5, y + 0.5, tileSize - 1, tileSize - 1);
    const label = (overview ? "MAP  " : "") + time(start) + (end > start ? `–${time(end)}` : "");
    ctx.fillStyle = background;
    ctx.fillRect(x + 4, y + labelY, ctx.measureText(label).width + 14, 28);
    ctx.fillStyle = "white";
    ctx.fillText(label, x + 11, y + labelY + 21);
  });
  const compress = (quality: number) => ctx.canvas.convertToBlob({ type: "image/webp", quality });
  let blob = await compress(0.35);
  if (blob.size > 200 * 1024) blob = await compress(0.18);
  if (blob.size > 200 * 1024) blob = await compress(0.09);
  if (blob.type !== "image/webp") throw new Error("无法编码 WebP");
  return new File([blob], `pi-point-${index}-${tiles[0].start}ms.webp`, { type: blob.type });
}

export function capturePointing(bridge: PointingBridge, onFailure: () => void) {
  const files: File[] = [];
  const tiles: Tile[] = [];
  let last: { region: Region; cursor: Cursor; pixels: Uint8ClampedArray; still: boolean } | undefined;
  let mapRegion: Region | undefined;
  const trail: Sample[] = [];
  let origin: Cursor | undefined;
  let outside = false;
  let next: number | undefined;
  let busy: Promise<void> | undefined;
  let cancelScreen: (() => void) | undefined;
  let cursorBusy = false;
  let failed = false;
  let closed = false;

  function fail() {
    if (!closed && !failed) onFailure();
    failed = true;
  }

  async function flush() {
    if (!tiles.length) return;
    const page = tiles.splice(0);
    files.push(await encodePage(page, files.length + 1));
  }

  async function frame(ms: number) {
    const points = trail.filter(p => ms - p.ms <= 1000);
    const cancel = new Promise<undefined>(resolve => { cancelScreen = () => resolve(undefined); });
    const result = await Promise.race([bridge.frame(last?.region, mapRegion), cancel]);
    cancelScreen = undefined;
    if (!result) { failed = true; return; }
    const { region, crop, cursor, overview }: PointingFrame = result;
    const path = points[0]?.displayId === cursor.displayId ? points : [];
    path.push({ ...cursor, ms });
    const still = path.every(p => Math.abs(p.x - cursor.x) <= 4 && Math.abs(p.y - cursor.y) <= 4);
    const ctx = context();
    await drawImage(ctx, crop);
    const pixels = ctx.getImageData(0, 0, tileSize, tileSize).data;
    if (!overview && last?.still && still && region.x === last.region.x && region.y === last.region.y &&
        Math.abs(last.cursor.x - cursor.x) <= 4 && Math.abs(last.cursor.y - cursor.y) <= 4 && unchanged(last.pixels, pixels)) {
      tiles[tiles.length - 1].end = ms;
      return;
    }
    if (tiles.length + (overview ? 2 : 1) > pageSize) await flush();
    if (overview) {
      tiles.push(await locator(overview, region, ms));
      mapRegion = region;
    }
    tiles.push({ canvas: ctx.canvas, start: ms, end: ms, labelY: drawTrail(ctx, region, path) });
    last = { region, cursor, pixels, still };
  }

  function requestFrame(ms: number) {
    next = ms + 500;
    busy = frame(ms).catch(fail).finally(() => { busy = undefined; });
  }

  return {
    get started() { return next !== undefined; },
    // 以 PCM 字节数为时钟。截屏慢时跳帧，不让请求排队或阻塞麦克风。
    tick(ms: number) {
      if (closed || failed) return;
      if (next !== undefined && ms >= next && !busy) requestFrame(ms);
      if (cursorBusy) return;
      cursorBusy = true;
      void bridge.cursor().then(cursor => {
        if (closed || failed) return;
        if (trail[0]?.displayId !== cursor.displayId) trail.length = 0;
        trail.push({ ...cursor, ms });
        while (trail.length && ms - trail[0].ms > 1000) trail.shift();
        if (next !== undefined) return;
        // 始终相对录音起点判定，慢移也能触发；连续两次越界才开始截屏。
        origin ??= cursor;
        const moved = cursor.displayId !== origin.displayId || Math.hypot(cursor.x - origin.x, cursor.y - origin.y) > 8;
        if (outside && moved) requestFrame(ms);
        outside = moved;
      }).catch(fail).finally(() => { cursorBusy = false; });
    },
    close() {
      closed = true;
      cancelScreen?.();
    },
    async finish() {
      closed = true;
      if (next === undefined) return { files, failed };
      // 收下已请求的最后一帧；不让系统授权弹窗无限拖住语音预览。
      const deadline = cancelScreen && window.setTimeout(cancelScreen, 500);
      await busy;
      window.clearTimeout(deadline);
      await flush();
      return { files, failed: failed || !files.length };
    },
  };
}
