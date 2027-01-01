import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

async function unique(path, create) {
  const ext = extname(path);
  for (let n = 0; ; n++) {
    const target = n ? join(dirname(path), `${basename(path, ext)} (${n})${ext}`) : path;
    try { await create(target); return target; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

// 只发布已完成的文件；同目录硬链接原子占名，断线不留下半个同名成果。
async function writeFile(path, produce) {
  const temp = join(dirname(path), `.${randomUUID()}.part`);
  const out = createWriteStream(temp, { flags: 'wx', mode: 0o600 });
  await once(out, 'open');
  try {
    await produce(out);
    return await unique(path, target => link(temp, target));
  } finally {
    out.destroy();
    await rm(temp, { force: true });
  }
}

async function archive(path, output, dest) {
  const script = fileURLToPath(new URL('./archive.py', import.meta.url));
  const proc = spawn('/usr/bin/python3', ['-I', script, path, ...(dest ? [dest] : [])], { stdio: ['ignore', 'pipe', 'inherit'] });
  const done = once(proc, 'close').then(([code]) => {
    if (code !== 0) throw new Error(dest ? '解压失败，请检查 ZIP 路径、格式及剩余空间' : '压缩失败，请检查文件权限和磁盘空间');
  });
  try {
    if (!output) return await done;
    await Promise.all([done, pipeline(proc.stdout, output, { end: false })]);
    const finished = once(output, 'finish');
    output.end();
    await finished;
  } finally { if (proc.exitCode === null) proc.kill(); }
}

const version = file => `${file.ino}-${file.size}-${file.mtimeMs}-${file.ctimeMs}`;

async function list(path) {
  const names = await readdir(path);
  const entries = [];
  for (let start = 0; start < names.length; start += 64) {
    await Promise.all(names.slice(start, start + 64).map(async name => {
      try {
        const file = await stat(join(path, name));
        if (file.isDirectory() || file.isFile()) entries.push({
          name, directory: file.isDirectory(), size: file.size, mtime: file.mtimeMs, version: version(file),
        });
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
      }
    }));
  }
  return entries;
}

async function download(path, res) {
  const file = await stat(path);
  if (!file.isDirectory() && !file.isFile()) throw new Error('请选择文件或目录');
  const name = basename(path) + (file.isDirectory() ? '.zip' : '');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, '%27')}`);
  res.setHeader('Content-Type', file.isDirectory() ? 'application/zip' : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (file.isDirectory()) return archive(path, res);
  res.setHeader('Content-Length', file.size);
  await pipeline(createReadStream(path), res);
}

const mediaTypes = new Map(Object.entries({
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.ogv': 'video/ogg', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.weba': 'audio/webm',
}));

async function preview(path, expected, range, res) {
  // 校验和读取同一描述符，文件被替换时不混用两个版本的分片。
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    if (!file.isFile()) throw new Error('请选择普通文件');
    if (expected !== version(file)) { res.statusCode = 412; return res.end(); }
    const { size } = file;
    const ext = extname(path).toLowerCase();
    const media = mediaTypes.get(ext);
    const limit = media ? 200 : /^\.(pdf|docx|pptx)$/.test(ext) ? 50
      : /^\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/.test(ext) ? 20
      : /^\.(xls[xm]?|xlt[xm])$/.test(ext) ? 8 : 5;
    if (size > limit * 1024 ** 2) { res.statusCode = 413; return res.end(); }
    let start = 0, end = size - 1;
    res.setHeader('Accept-Ranges', 'bytes');
    if (range !== undefined || !media) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
      if (match) {
        start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
        if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
      }
      if (!match || start > end) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.end();
      }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.setHeader('Content-Disposition', media ? 'inline' : 'attachment');
    res.setHeader('Content-Type', media || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; media-src 'self'");
    res.setHeader('Content-Length', end - start + 1);
    if (!size) return res.end();
    await pipeline(handle.createReadStream({ start, end }), res);
  } finally { await handle.close(); }
}

async function readText(req) {
  req.setEncoding('utf8');
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw;
}

// 预览与写入分两次请求；只在本实例内存保留最近的待确认计划，不把含密钥的文件放进工作区。
export function createConfigFiles(core, withConfig, changed) {
  let pending, expiry, busy = false;
  const clear = () => { clearTimeout(expiry); pending = undefined; };
  return async (action, req, res, send, providersOnly) => {
    if (busy) throw new Error('正在处理配置，请稍候');
    busy = true;
    try {
      const raw = await readText(req);
      if (action === 'config-preview') return await withConfig(async deps => {
        const plan = await core.prepareConfigImport(deps, raw, providersOnly);
        clear();
        pending = { id: randomUUID(), host: deps.host, apply: plan.apply, counts: providersOnly && plan.providerChanges };
        expiry = setTimeout(clear, 30 * 60_000);
        expiry.unref();
        return send({ id: pending.id, ...plan.preview });
      });
      const input = JSON.parse(raw);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('配置请求格式错误');
      if (action === 'config-export') return await withConfig(async deps => {
        let content;
        if (providersOnly) {
          const { file } = await core.collectProviderConfig(deps.host);
          res.setHeader('X-Provider-Count', file.providers.length);
          res.setHeader('X-Credential-Count', file.providers.filter(entry => entry.apiKey).length);
          content = `${JSON.stringify(file, null, 2)}\n`;
        } else {
          core.validateConfigScopes(input.scopes);
          content = await core.buildConfig(deps, input.scopes);
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment');
        return res.end(content);
      });
      if (input.mode === null) {
        if (pending && pending.id === input.id) clear();
        return send({ canceled: true });
      }
      if (!pending || pending.id !== input.id) throw new Error('导入预览已失效，请重新选择配置文件');
      if (!['replace', 'merge', 'skip'].includes(input.mode)) throw new Error('请选择导入方式');
      const { apply, host, counts } = pending;
      clear();
      return await withConfig(async deps => {
        if (deps.host !== host) throw new Error('实例已重启，请重新选择配置文件');
        const result = await apply(input.mode);
        changed();
        return send(counts ? { ...counts, ok: !result.failed, failed: result.failed, errors: [], warnings: result.warnings } : result);
      });
    } catch (error) {
      // JSON 解析和宿主错误可能附带输入原文，不能将其作为报错发回网页。
      if (error instanceof SyntaxError || error instanceof TypeError || error.code || error.data) throw new Error('配置处理失败，请检查文件和实例状态');
      throw error;
    } finally { busy = false; }
  };
}

export async function files(req, res, downloads, answer, config) {
  res.setHeader('Cache-Control', 'no-store');
  const send = value => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(value));
  };
  try {
    const url = new URL(req.url, 'http://instance');
    const action = url.pathname.slice('/_cloud/files/'.length);
    const reading = req.method === 'GET';
    if (!reading && req.method !== 'POST') throw new Error('不支持的请求');
    let input;
    if (reading || action === 'upload') input = { path: url.searchParams.get('path') };
    else {
      if (['config-preview', 'config-apply', 'config-export'].includes(action)) {
        return await config(action, req, res, send, url.searchParams.get('providers') === '1');
      }
      input = JSON.parse(await readText(req));
      if (action === 'answer') return send(await answer(input));
    }
    if (typeof input.path !== 'string' || !isAbsolute(input.path) || input.path.includes('\0')) throw new Error('请使用实例内的绝对路径');
    const path = resolve(input.path);
    if (reading && action === 'list') return send({ path, entries: await list(path), downloads });
    if (path === '/') throw new Error('请先选择具体的文件或目录');
    if (reading && action === 'download') return await download(path, res);
    if (reading && action === 'preview') return await preview(path, url.searchParams.get('version'), req.headers.range, res);
    if (reading) throw new Error('未知读取操作');
    if (action === 'mkdir') return send({ path: await unique(path, target => mkdir(target)) });
    if (action === 'upload') {
      await mkdir(dirname(path), { recursive: true });
      return send({ path: await writeFile(path, out => pipeline(req, out)) });
    }
    if (action === 'zip') {
      const source = await realpath(path);
      return send({ path: await writeFile(source + '.zip', out => archive(source, out)) });
    }
    if (action === 'extract') {
      if (!(await stat(path)).isFile()) throw new Error('请选择 ZIP 文件');
      const base = basename(path, extname(path));
      const dest = await unique(join(dirname(path), ['.', '..'].includes(base) ? '解压' : base), target => mkdir(target));
      try { await archive(path, null, dest); }
      catch (error) { await rm(dest, { recursive: true, force: true }); throw error; }
      return send({ path: dest });
    }
    throw new Error('未知文件操作');
  } catch (error) {
    if (res.headersSent || res.destroyed) return res.destroy();
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Length');
    res.statusCode = 400;
    send({ error: req.url === '/_cloud/files/answer' ? { message: error.message } : error.message });
  }
}
