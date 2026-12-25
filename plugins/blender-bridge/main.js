const { spawn, execFile } = require('node:child_process');
const { accessSync, constants, existsSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

const viewId = 'blender';
const open = 'blender-bridge-local.open';
const release = 'blender-bridge-local.release';
let current;
let lastError;

function send(link, data) {
  if (link.pipe.writable) link.pipe.write(JSON.stringify(data) + '\n');
}

function disconnect(link, reason) {
  clearTimeout(link.startTimer);
  clearTimeout(link.lease);
  if (link === current) {
    current = undefined;
    lastError = reason;
  }
  // 关闭控制管道让原生窗口恢复；绝不向 Blender 发送终止信号。
  if (!link.pipe.destroyed) link.pipe.end();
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
  try { accessSync(file, constants.X_OK); return true; }
  catch { return false; }
}

function findBlender() {
  return ['/Applications', join(homedir(), 'Applications')]
    .map(dir => join(dir, 'Blender.app/Contents/MacOS/Blender')).find(executable);
}

function checkEnvironment() {
  const uv = [...(process.env.PATH || '').split(':'), join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']
    .some(dir => dir && executable(join(dir, 'uv')));
  const blender = Boolean(findBlender());
  const native = existsSync(join(__dirname, 'dock.dylib'));
  // 与实际服务共用解释器路径，但不启动服务或连接工程。
  return new Promise(resolve => {
    execFile('/bin/sh', ['launch.sh', '--check'], { cwd: join(__dirname, 'mcp'), timeout: 5000 }, (err, stdout) => {
      resolve({ blender, native, uv, mcpVersion: stdout.trim(), mcpError: Boolean(err) });
    });
  });
}

function launch(sessionId) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('Blender 桥接需要 Apple 芯片 Mac');
  const exe = findBlender();
  if (!exe) throw Error('请先将 Blender.app 放到「应用程序」');
  const child = spawn(exe, ['--python', join(__dirname, 'bridge.py')], {
    detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    env: { ...process.env, CK_DOCK_HOST: String(process.ppid), PYTHONDONTWRITEBYTECODE: '1' },
  });
  const link = { sessionId, state: 'starting', pipe: child.stdio[3], visible: true };
  current = link;
  child.unref();
  const fail = err => disconnect(link, err.message);
  child.once('error', fail);
  child.once('exit', (code, signal) => disconnect(link, code === 0 ? null : `Blender 已退出：${signal || code}`));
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
  link.startTimer = setTimeout(() => disconnect(link, '未收到 Blender 启动回执，已保留独立窗口'), 30000);
  return link;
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
  if (channel === 'blender.dock') {
    if (!Array.isArray(dock) || dock.length !== 11 || !dock.every(Number.isFinite)) throw Error('无法测量面板位置');
    if (current && current.sessionId !== sessionId) {
      if (current.state !== 'free') throw Error('请先执行「恢复 Blender 独立窗口」');
      disconnect(current);
    }
    const link = current || launch(sessionId);
    lastError = null;
    link.state = 'starting';
    link.lastSize = null;
    send(link, { dock });
    sync(link, true, dock.slice(8));
  } else if (channel === 'blender.release') {
    if (current?.sessionId === sessionId) releaseWindow();
  } else if (channel === 'blender.sync') {
    if (current?.sessionId === sessionId && current.state !== 'free') {
      if (typeof visible !== 'boolean' || !Array.isArray(size) || size.length !== 3 || !size.every(Number.isFinite)) throw Error('无效面板尺寸');
      sync(current, visible, size);
    }
  } else throw Error('未知的 Blender 面板请求');
  const state = !current || (current.state === 'free' && current.sessionId !== sessionId)
    ? 'idle' : current.sessionId === sessionId ? current.state : 'other';
  return { state, error: lastError };
};
