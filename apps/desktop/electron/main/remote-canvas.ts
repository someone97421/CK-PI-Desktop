import { randomUUID } from "node:crypto";
import type { PluginViewCaptureResult } from "@pi-desktop/plugin-sdk";

// 仅在工具请求截图时持有回执，画布页面、鼠标键盘和渲染均由访问端负责。
const pending = new Map<string, {
  sessionId: string;
  canvasId: string;
  finish: (shot?: PluginViewCaptureResult, error?: string) => void;
}>();

export function requestCanvasCapture(sessionId: string, canvasId: string, send: (requestId: string) => void) {
  const requestId = randomUUID();
  return new Promise<PluginViewCaptureResult>((resolve, reject) => {
    const finish = (shot?: PluginViewCaptureResult, error?: string) => {
      clearTimeout(timer);
      pending.delete(requestId);
      if (shot?.mimeType === "image/png" && typeof shot.data === "string" && shot.data.startsWith("iVBORw0KGgo") &&
          shot.width > 0 && shot.height > 0) resolve(shot);
      else reject(new Error(error || "远端画布未返回有效截图"));
    };
    const timer = setTimeout(() => finish(undefined, "画布截图超时，请在远控端打开当前项目"), 20_000);
    pending.set(requestId, { sessionId, canvasId, finish });
    try { send(requestId); } catch (error) { finish(undefined, String(error)); }
  });
}

export function receiveCanvasCapture(sessionId: string, canvasId: string, payload: unknown) {
  const { requestId, shot, error } = payload as { requestId: string; shot?: PluginViewCaptureResult; error?: string };
  const task = pending.get(requestId);
  if (!task || task.sessionId !== sessionId || task.canvasId !== canvasId) return { ok: false };
  task.finish(shot, error);
  return { ok: true };
}
