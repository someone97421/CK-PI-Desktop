import { randomUUID } from 'node:crypto';
import { constants, watch } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_MIME, resolveRealOpenablePath, resolveRealPathWithinRoot } from '../../../packages/host-runtime/dist/workspace-files.js';
import { MEDIA_MIME_BY_EXTENSION } from '../../../packages/shared/dist/index.js';
import { resolveSessionWorkspace } from '../../desktop/electron/main/runtime/session-workspace.ts';
import { localPath } from '../web/common.mjs';

const types = new Map(Object.entries({
  ...IMAGE_MIME, ...MEDIA_MIME_BY_EXTENSION,
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', wasm: 'application/wasm',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
}));

// 按会话而非当前可见项目解析。每个预览使用独立虚拟源，只在所属 target 的 CDP 管道里响应。
export async function resolvePreview(host, root, sessionId, raw) {
  const workspace = await resolveSessionWorkspace(host, sessionId);
  const path = /^file:/i.test(raw) ? fileURLToPath(raw) : raw;
  const dir = await localPath(root, workspace.path);
  let file = await resolveRealOpenablePath(path, dir);
  if (!file && /^[\w-]+$/.test(sessionId)) {
    const scratch = join(await realpath(root), 'home/.pi-desktop/scratch', sessionId);
    const candidate = await resolveRealOpenablePath(path, scratch);
    if (candidate?.startsWith(scratch + sep)) file = candidate;
  }
  if (!file || !/\.html?$/i.test(file) || !(await stat(file)).isFile()) {
    throw new Error('需要当前会话工作区内已有的 HTML 文件');
  }
  await localPath(root, file);
  const origin = `https://${randomUUID()}.preview.invalid`;
  return { origin, dir: dirname(file), url: `${origin}/${encodeURIComponent(basename(file))}` };
}

async function resource(preview, request) {
  const url = new URL(request.url);
  if (url.origin !== preview?.origin || !['GET', 'HEAD'].includes(request.method)) return null;
  const file = await resolveRealPathWithinRoot(preview.dir, decodeURIComponent(url.pathname));
  // 目录本身也可能在打开后被替换为软链接，不能仅与新解析出的根比较。
  if (!file?.startsWith(preview.dir + sep)) return null;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return null;
    const type = types.get(extname(file).slice(1).toLowerCase()) ?? 'application/octet-stream';
    return {
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: type }, { name: 'Cache-Control', value: 'no-store' }],
      body: request.method === 'GET' ? await handle.readFile('base64') : '',
    };
  } finally { await handle.close(); }
}

export async function respond(page, { requestId, request }) {
  let response;
  try { response = await resource(page.tab.preview, request); }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof URIError)) console.warn('读取预览资源失败', error);
  }
  if (page.destroyed) return;
  if (response) await page.send('Fetch.fulfillRequest', { requestId, ...response });
  else await page.send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' });
}

export function watchPreview(page, url) {
  const preview = page.tab.preview;
  if (!preview || !url.startsWith(`${preview.origin}/`)) return;
  let timer;
  const watcher = watch(preview.dir, { persistent: false }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (page.getURL().startsWith(`${preview.origin}/`)) {
        void page.action('reload').catch(error => console.warn('刷新预览失败', error));
      }
    }, 250);
  });
  watcher.on('error', error => console.warn('监听预览目录失败', error));
  return () => { clearTimeout(timer); watcher.close(); };
}
