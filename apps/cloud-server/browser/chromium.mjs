import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

// Chromium 的调试管道使用 fd 3/4、NUL 分帧；不开放可被其他实例或网页访问的调试端口。
export function launchChromium(root, executable, proxy) {
  if (process.getuid() === 0) throw new Error('请以非 root 用户启动 Chromium 并保留沙箱');
  const home = join(root, 'home');
  const dir = join(home, '.pi-desktop', 'chromium');
  const downloads = join(home, 'Downloads');
  const tmp = join(dir, 'tmp');
  for (const path of [downloads, tmp]) mkdirSync(path, { recursive: true });
  const child = spawn(executable, [
    '--headless=new', '--remote-debugging-pipe', '--no-startup-window', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--window-size=1280,800',
    ...(process.platform === 'darwin' ? ['--use-mock-keychain', '--password-store=basic'] : []),
    `--user-data-dir=${join(dir, 'profile')}`, proxy ? `--proxy-server=${proxy}` : '--no-proxy-server',
  ], {
    detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], cwd: dir,
    env: {
      PATH: process.env.PATH, LANG: process.env.LANG || 'C.UTF-8', HOME: home, TMPDIR: tmp,
      XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local/share'), XDG_STATE_HOME: join(home, '.local/state'),
    },
  });
  const [, , stderr, input, output] = child.stdio;
  const events = new EventEmitter();
  const pending = new Map();
  let seq = 0, buffer = '', diagnostic = '', failure, closing;
  const exited = new Promise(resolve => child.once('close', resolve));
  stderr.setEncoding('utf8').on('data', text => { diagnostic = (diagnostic + text).slice(-1024); });

  function finish(id, error, result) {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(error);
    else call.resolve(result);
  }
  function send(method, params = {}, sessionId) {
    if (failure) return Promise.reject(failure);
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const message = JSON.stringify({ id, method, params, sessionId });
      const timer = setTimeout(() => finish(id, new Error(`Chromium ${method} 超时`)), 30_000);
      pending.set(id, { resolve, reject, timer });
      input.write(message + '\0', error => { if (error) finish(id, error); });
    });
  }
  function close() {
    if (!closing) {
      const timer = setTimeout(() => {
        if (!child.pid) return;
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') console.error('Chromium 退出失败', error); }
      }, 3000);
      closing = exited.finally(() => clearTimeout(timer));
      if (!failure) void send('Browser.close').catch(() => {});
    }
    return closing;
  }
  function disconnect(error) {
    if (failure) return;
    failure = error;
    for (const id of pending.keys()) finish(id, error);
    close();
    events.emit('disconnect', error);
  }
  child.on('error', disconnect);
  child.once('close', code => disconnect(new Error(`Chromium 已退出 (${code}) ${diagnostic}`)));
  input.on('error', disconnect);
  output.on('error', disconnect);
  output.once('end', () => disconnect(new Error(`Chromium 管道关闭 ${diagnostic}`)));
  output.setEncoding('utf8').on('data', text => {
    const parts = (buffer + text).split('\0');
    buffer = parts.pop();
    for (const part of parts) {
      let message;
      try { message = JSON.parse(part); } catch (error) { disconnect(error); return; }
      const { id, method, params, sessionId, result, error } = message;
      if (id) finish(id, error && new Error(`${error.code}: ${error.message}`), result);
      else events.emit('message', method, params, sessionId);
    }
  });
  return { events, send, close, downloads };
}
