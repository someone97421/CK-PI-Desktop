import { desktopCapturer, screen, systemPreferences } from "electron";
import { followCursor, regionSize, tileSize, type PointingFrame, type Region } from "../../shared/voice-pointing";

// 只响应录音帧的拉取，不在主进程保留定时器、原屏或跨会话状态。
export async function samplePointing(kind: "cursor" | "frame", previous?: Region, locator?: Region) {
  const point = screen.getCursorScreenPoint();
  const { id, bounds } = screen.getDisplayNearestPoint(point);
  const cursor = { displayId: id, x: point.x - bounds.x, y: point.y - bounds.y };
  if (kind === "cursor") return cursor;
  const region = followCursor(cursor, bounds, previous);
  const { width, height } = bounds;
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width, height } });
  const image = sources.find(source => source.display_id === String(id))?.thumbnail;
  if (!image || image.isEmpty() || (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("screen") !== "granted")) {
    throw new Error("无法获取鼠标所在屏幕");
  }
  // 缩略图实际大小可能与请求不一致，按两个轴的真实比例换算，避免混合 DPI 偏移。
  const size = image.getSize();
  const sx = size.width / width;
  const sy = size.height / height;
  const x = Math.round(region.x * sx);
  const y = Math.round(region.y * sy);
  const crop = image.crop({ x, y,
    width: Math.min(size.width - x, Math.round(regionSize * sx)),
    height: Math.min(size.height - y, Math.round(regionSize * sy)),
  }).resize({ width: tileSize, height: tileSize });
  const frame: PointingFrame = { cursor, region, crop: new Uint8Array(crop.toPNG()) };
  if (locator?.displayId !== id || locator.width !== width || locator.height !== height ||
      Math.max(Math.abs(region.x - locator.x), Math.abs(region.y - locator.y)) >= regionSize / 2) {
    const overview = image.resize(width >= height ? { width: tileSize } : { height: tileSize });
    frame.overview = new Uint8Array(overview.toPNG());
  }
  return frame;
}
