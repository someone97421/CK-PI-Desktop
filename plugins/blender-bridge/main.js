const { spawn, execFile } = require('node:child_process');
const { accessSync, constants, existsSync, readFileSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const { join, delimiter, basename, isAbsolute } = require('node:path');
const run = require('node:util').promisify(execFile);
const { createServer } = require('node:net');
const { randomUUID } = require('node:crypto');
const windows = process.platform === 'win32';
const { createInterface } = require('node:readline');

const viewId = 'blender';
const open = 'blender-bridge-local.open';
const release = 'blender-bridge-local.release';
let current;
let lastError;
let customPath;

function send(link, data) {
  if (link.server?.listening) Object.assign(link.pending, data);
  else if (link.pipe?.writable) link.pipe.write(JSON.stringify(data) + '\n');
}

function disconnect(link, reason) {
  clearTimeout(link.startTimer);
  clearTimeout(link.lease);
  if (link === current) {
    current = undefined;
    lastError = reason;
  }
  // 关闭控制管道让原生窗口恢复；绝不向 Blender 发送终止信号。
  if (link.server?.listening) link.server.close();
  link.pipe?.destroy();
}

async function receive(link, line) {
  if (link !== current) return;
  const msg = JSON.parse(line);
  if (msg.state) {
    clearTimeout(link.startTimer);
    if (msg.state !== 'ready') link.state = msg.state;
    if (msg.state === 'free') clearTimeout(link.lease);
    if (msg.error) {
      lastError = msg.error;
      if (msg.state === 'docked') await pi.ui.showToast(msg.error);
    }
  }
  if (msg.selection && link.state === 'docked' && link.visible) {
    const references = msg.selection.map(data => ({
      label: data.name, description: `Blender · ${data.type}`, data, viewId,
    }));
    try {
      const result = await pi.composer.insertReferences({ sessionId: link.sessionId, references });
      send(link, { feedback: result.inserted ? `已引用 ${result.inserted} 项` : '未插入' });
    } catch (err) {
      send(link, { feedback: '引用失败' });
      await pi.ui.showToast(err.message);
    }
  }
}

function executable(file) {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); }
  catch { return false; }
}

function findBlender() {
  if (customPath) return executable(customPath) ? customPath : undefined;
  if (windows) return require('./windows').findBlender();
  return ['/Applications', join(homedir(), 'Applications')]
    .map(dir => join(dir, 'Blender.app/Contents/MacOS/Blender')).find(executable);
}

async function blenderVersion(file) {
  if (!file) return '';
  // 只读版本信息，选择路径或打开面板时不执行用户选中的程序。
  const options = { windowsHide: true, timeout: 5000 };
  const result = windows
    ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Diagnostics.FileVersionInfo]::GetVersionInfo($env:BLENDER_FILE).ProductVersion'],
      { ...options, env: { ...process.env, BLENDER_FILE: file } })
    : await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(file, '../../Info.plist')], options);
  return result.stdout.trim();
}

async function checkEnvironment() {
  const uv = [...(process.env.PATH || '').split(delimiter), join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']
    .some(dir => dir && executable(join(dir, windows ? 'uv.exe' : 'uv')));
  const file = findBlender();
  const native = (windows ? ['dock_win.py', 'mcp/win_pipe.py'] : ['dock.dylib']).every(file => existsSync(join(__dirname, file)));
  const { command, args } = JSON.parse(readFileSync(join(__dirname, 'manifest.json'), 'utf8')).contributes.mcpServers[0];
  // 与实际服务共用解释器路径，但不启动服务或连接工程。
  const options = { cwd: __dirname, timeout: 5000, windowsHide: true };
  const [version, mcp] = await Promise.allSettled([
    blenderVersion(file), run(command, [...args, windows ? '-Check' : '--check'], options),
  ]);
  return {
    blender: Boolean(file), blenderPath: customPath || file, custom: Boolean(customPath),
    version: version.status === 'fulfilled' ? version.value : '', native, uv,
    mcpVersion: (mcp.status === 'fulfilled' ? mcp.value.stdout : mcp.reason.stdout || '').trim(),
    mcpError: mcp.status === 'rejected',
  };
}

function launch(sessionId) {
  if (!windows && (process.platform !== 'darwin' || process.arch !== 'arm64')) throw Error('需要 Windows 或 Apple 芯片 Mac');
  const exe = findBlender();
  if (!exe) throw Error('未找到 Blender，请重新选择路径');
  const link = { sessionId, state: 'starting', visible: true, pending: {} };
  current = link;
  const env = { ...process.env, CK_DOCK_HOST: String(process.ppid), PYTHONDONTWRITEBYTECODE: '1' };
  if (windows) {
    env.CK_DOCK_PIPE = `\\\\.\\pipe\\ck-dock-${randomUUID()}`;
    env.CK_DOCK_SESSION = sessionId;
    link.server = createServer(pipe => {
      if (current !== link || link.pipe) return pipe.destroy();
      link.server.close();
      connect(link, pipe);
      send(link, link.pending);
    });
    link.server.once('error', err => disconnect(link, err.message));
    link.server.listen(env.CK_DOCK_PIPE);
  }
  const child = spawn(exe, ['--python', join(__dirname, 'bridge.py')], {
    detached: true, stdio: windows ? 'ignore' : ['ignore', 'ignore', 'ignore', 'pipe'], env,
  });
  child.unref();
  child.once('error', err => disconnect(link, err.message));
  child.once('exit', (code, signal) => disconnect(link, code === 0 ? null : `Blender 已退出：${signal || code}`));
  if (!windows) connect(link, child.stdio[3]);
  link.startTimer = setTimeout(() => disconnect(link, '未收到 Blender 启动回执，已保留独立窗口'), 30000);
  return link;
}

function connect(link, pipe) {
  link.pipe = pipe;
  const fail = err => disconnect(link, err.message);
  link.pipe.on('error', fail);
  // 正常退出时管道可能先于 exit 关闭，优先保留进程退出码。
  link.pipe.once('end', () => {
    if (link === current) setTimeout(() => {
      if (link === current) disconnect(link, 'Blender 桥接已断开');
    }, 300);
  });
  const lines = createInterface({ input: link.pipe });
  lines.on('error', fail);
  lines.on('line', line => receive(link, line).catch(err => console.error('Blender:', err.message)));
}

function sync(link, visible, size) {
  const key = JSON.stringify([visible, ...size]);
  if (link.lastSize !== key) {
    link.visible = visible;
    link.lastSize = key;
    send(link, { visible, size });
  }
  clearTimeout(link.lease);
  // 面板异常销毁时不能遗留一个无边框窗口。正常切标签时只暂时隐藏。
  link.lease = setTimeout(() => send(link, { release: true }), visible ? 12000 : 90000);
}

function releaseWindow() {
  if (!current) return;
  if (current.state === 'starting') disconnect(current, null);
  else send(current, { release: true });
}

exports.onLoad = async () => {
  customPath = (await pi.plugin.getSettings()).blenderPath;
  await pi.commands.register({ id: open, title: '打开 Blender', run: () => pi.ui.revealView({ viewId }) });
  await pi.commands.register({ id: release, title: '恢复 Blender 独立窗口', run: releaseWindow });
};
exports.onUnload = async () => {
  if (current) disconnect(current);
  await Promise.all([open, release].map(id => pi.commands.unregister(id)));
};
exports.onPanelInvoke = async (channel, payload = {}) => {
  const { sessionId, size, visible, dock } = payload;
  if (!sessionId || sessionId.startsWith('remote:')) throw Error('需要本机对话');
  if (channel === 'blender.check') return checkEnvironment();
  if (channel === 'blender.setPath') {
    let file = payload.path;
    if (file !== '') {
      if (!windows && /\.app$/i.test(file)) file = join(file, 'Contents/MacOS/Blender');
      const name = windows ? 'blender.exe' : 'Blender';
      if (!isAbsolute(file) || basename(file).toLowerCase() !== name.toLowerCase() || !executable(file)) {
        throw Error(`请选择有效的 ${windows ? 'blender.exe' : 'Blender.app'}`);
      }
    }
    await pi.plugin.setSettings({ blenderPath: file });
    customPath = file;
    lastError = null;
    return checkEnvironment();
  }
  if (channel === 'blender.dock') {
    if (!Array.isArray(dock) || dock.length !== (windows ? 5 : 11) || !dock.every(Number.isFinite)) throw Error('无法测量面板位置');
    if (current && current.sessionId !== sessionId) {
      if (current.state !== 'free') throw Error('请先执行「恢复 Blender 独立窗口」');
      disconnect(current);
    }
    const link = current || launch(sessionId);
    lastError = null;
    link.state = 'starting';
    link.lastSize = null;
    send(link, { dock });
    sync(link, true, windows ? dock : dock.slice(8));
  } else if (channel === 'blender.release') {
    if (current?.sessionId === sessionId) releaseWindow();
  } else if (channel === 'blender.sync') {
    if (current?.sessionId === sessionId && current.state !== 'free') {
      if (typeof visible !== 'boolean' || !Array.isArray(size) || size.length !== (windows ? 5 : 3) || !size.every(Number.isFinite)) throw Error('无效面板尺寸');
      sync(current, visible, size);
    }
  } else throw Error('未知的 Blender 面板请求');
  const state = !current || (current.state === 'free' && current.sessionId !== sessionId)
    ? 'idle' : current.sessionId === sessionId ? current.state : 'other';
  return { state, error: lastError };
};
