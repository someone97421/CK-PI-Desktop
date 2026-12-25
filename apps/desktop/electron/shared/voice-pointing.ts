// 仅供桌面预加载桥使用，不进入远程调用表。
export const VOICE_POINTING = "voice:pointing";
export const regionSize = 640;
export const tileSize = 320;
export type Point = { x: number; y: number };
export type Cursor = Point & { displayId: number };
export type Region = Point & { displayId: number; width: number; height: number };
export type PointingFrame = {
  cursor: Cursor;
  region: Region;
  crop: Uint8Array<ArrayBuffer>;
  overview?: Uint8Array<ArrayBuffer>;
};
export type PointingBridge = {
  cursor(): Promise<Cursor>;
  canContinueRecording(holdRightAlt: boolean): Promise<boolean>;
  frame(previous?: Region, locator?: Region): Promise<PointingFrame>;
};

// 全程使用桌面逻辑坐标。只移动越过内框的轴，抵达屏幕边缘后让指针继续移动。
export function followCursor(cursor: Cursor, bounds: { width: number; height: number }, previous?: Region): Region {
  const { width, height } = bounds;
  const { displayId } = cursor;
  const same = previous?.displayId === displayId && previous.width === width && previous.height === height;
  function origin(pointer: number, size: number, last?: number) {
    const center = pointer - regionSize / 2;
    const value = last === undefined ? center : Math.max(center - 160, Math.min(center + 160, last));
    return Math.max(0, Math.min(size - regionSize, value));
  }
  return {
    displayId, width, height,
    x: origin(cursor.x, width, same ? previous.x : undefined),
    y: origin(cursor.y, height, same ? previous.y : undefined),
  };
}
