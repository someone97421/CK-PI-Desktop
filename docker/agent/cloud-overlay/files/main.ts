import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { dialog, shell, type Session, type OpenDialogOptions, type SaveDialogOptions } from 'electron';

// 每次远控调用独立挂起。先把选择器返回给发起页面，用户选完再继续原处理器，不重放写操作。
type Call = { reply: (value: object) => void; reveal?: string; download?: string };
const calls = new AsyncLocalStorage<Call>();
const waiting = new Map<string, (paths: string[]) => Promise<object>>();
export function cloudInvoke<T extends object>(run: () => Promise<T>): Promise<T | object> {
  return new Promise(resolve => {
    const call: Call = { reply: resolve };
    calls.run(call, async () => {
      try {
        const result = await run();
        call.reply(call.reveal || call.download ? { ...result, cloudReveal: call.reveal, cloudDownload: call.download } : result);
      } catch (error) {
        call.reply({ ok: false, error: { code: 'INTERNAL', message: String(error) } });
      }
    });
  });
}

export function answer({ id, paths }: { id: string; paths: string[] }) {
  const resume = waiting.get(id);
  if (!resume || !Array.isArray(paths) || !paths.every(p => typeof p === 'string' && isAbsolute(p))) throw new Error('文件选择已失效');
  return resume(paths);
}

function choose(options: OpenDialogOptions | SaveDialogOptions, save: boolean) {
  const call = calls.getStore();
  if (!call) return Promise.resolve([] as string[]);
  const properties = (options as OpenDialogOptions).properties;
  const initial = options.defaultPath;
  const folder = initial && isAbsolute(initial) && statSync(initial, { throwIfNoEntry: false })?.isDirectory();
  const picker = {
    title: options.title, save, multiple: properties?.includes('multiSelections'), directory: properties?.includes('openDirectory'),
    path: initial && isAbsolute(initial) ? folder ? initial : dirname(initial) : save ? '/data/outputs' : '/data/workspace',
    name: save && initial && !folder ? basename(initial) : undefined,
    extensions: options.filters?.flatMap(filter => filter.extensions),
  };
  return new Promise<string[]>(resolve => {
    const id = randomUUID();
    const timer = setTimeout(() => { waiting.delete(id); resolve([]); }, 30 * 60_000);
    timer.unref();
    waiting.set(id, paths => new Promise(reply => {
      clearTimeout(timer);
      waiting.delete(id);
      call.reply = reply;
      resolve(paths);
    }));
    call.reply({ cloudDialog: { id, picker } });
  });
}

type Download = { path: string; state: string; received: number; total: number };
export const downloads: Download[] = [];
export function installCloudFiles(browser: Session) {
  // 复用原 IPC 的校验、导入导出和取消分支，只替换在 Xvfb 上不可操作的系统界面。
  Object.assign(dialog, {
    async showOpenDialog(...args: unknown[]) {
      const filePaths = await choose(args.at(-1) as OpenDialogOptions, false);
      return { filePaths, canceled: !filePaths.length };
    },
    async showSaveDialog(...args: unknown[]) {
      const [filePath] = await choose(args.at(-1) as SaveDialogOptions, true);
      return { filePath, canceled: !filePath };
    },
  });
  Object.assign(shell, {
    showItemInFolder(path: string) {
      const call = calls.getStore();
      if (call) call.reveal = statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : dirname(path);
    },
    async openPath(path: string) {
      const call = calls.getStore();
      if (!call) return '请从云端文件面板打开';
      const file = statSync(path, { throwIfNoEntry: false });
      if (file?.isDirectory()) call.reveal = path;
      else if (file?.isFile()) call.download = path;
      else return '文件不存在';
      return '';
    },
  });
  browser.on('will-download', (event, item) => {
    const name = basename(item.getFilename());
    const safe = ['', '.', '..'].includes(name) ? 'download' : name;
    const ext = extname(safe);
    const row = { path: join('/data/downloads', safe), received: 0, total: item.getTotalBytes(), state: 'progressing' };
    try {
      let n = 0;
      while (lstatSync(row.path, { throwIfNoEntry: false }) || downloads.some(d => d.path === row.path && d.state === 'progressing')) {
        row.path = join('/data/downloads', `${basename(safe, ext)} (${++n})${ext}`);
      }
      item.setSavePath(row.path);
      item.on('updated', () => { row.received = item.getReceivedBytes(); row.total = item.getTotalBytes(); });
      item.once('done', (_, state) => { row.received = item.getReceivedBytes(); row.state = state; });
    } catch {
      event.preventDefault();
      row.state = 'interrupted';
    }
    downloads.unshift(row);
    for (let i = downloads.length - 1; i >= 30; i--) if (downloads[i].state !== 'progressing') downloads.splice(i, 1);
  });
}
