export interface Listing {
  path: string;
  entries: { name: string; directory: boolean; size: number; mtime: number; version: string }[];
  downloads: {
    path: string; received: number; total: number;
    state: "progressing" | "completed" | "interrupted" | "cancelled";
  }[];
}

const base = "/_cloud/files/";
const url = (action: string, path: string) => `${base}${action}?path=${encodeURIComponent(path)}`;
export const downloadUrl = (path: string) => url("download", path);
export const previewUrl = (path: string, version: string) => `${url("preview", path)}&version=${encodeURIComponent(version)}`;

export async function readRange(endpoint: string, size: number, start: number, end: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (start === end) return new Uint8Array();
  const response = await send(endpoint, {
    signal, cache: "no-store", redirect: "error", headers: { Range: `bytes=${start}-${end - 1}` },
  });
  if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${start}-${end - 1}/${size}`) {
    await response.body?.cancel();
    throw new Error(`Invalid range response: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function send(endpoint: string, init: RequestInit) {
  const response = await fetch(endpoint, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `HTTP ${response.status}`);
  }
  return response;
}

export function postConfig(action: "export" | "preview" | "apply", body: File | string, providersOnly = false) {
  return send(`${base}config-${action}${providersOnly ? "?providers=1" : ""}`, {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" }, body,
  });
}

async function request<T>(endpoint: string, init: RequestInit): Promise<T> {
  const response = await send(endpoint, init);
  return response.json();
}

export function list(path: string, signal: AbortSignal) {
  return request<Listing>(url("list", path), { signal, cache: "no-store" });
}

export function change(action: "mkdir" | "extract" | "zip", path: string) {
  return request<{ path: string }>(base + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }),
  });
}

// fetch 没有通用的请求体进度事件，直接传 File，避免大文件整块读入内存。
export function upload(path: string, file: File, signal: AbortSignal, progress: (bytes: number) => void) {
  return new Promise<{ path: string }>((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url("upload", path));
    xhr.responseType = "json";
    xhr.upload.onprogress = (event) => progress(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.path) resolve(xhr.response);
      else reject(new Error(xhr.response?.error || `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new TypeError("Network error"));
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    xhr.onabort = () => reject(signal.reason);
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    xhr.send(file);
  });
}
