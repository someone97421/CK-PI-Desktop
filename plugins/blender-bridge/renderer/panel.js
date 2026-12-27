const params = new URLSearchParams(location.search);
const sessionId = params.get('piSessionId');
const remote = params.get('piRemoteView') === '1';
const action = document.getElementById('action');
const info = document.getElementById('info');
const warning = document.getElementById('error');
const setup = document.getElementById('setup');
const check = document.getElementById('check');
const copy = document.getElementById('copy');
const feedback = document.getElementById('feedback');
const manual = document.getElementById('manual');
const choose = document.getElementById('choose');
const reset = document.getElementById('reset');
const file = document.getElementById('file');
const windows = !remote && navigator.platform.startsWith('Win');
let surface;
let shown = false;
let canLaunch = false;

function statusRow(id, ok, text) {
  const row = document.getElementById(id);
  row.dataset.ok = ok;
  row.textContent = text;
}

async function checkEnvironment(path) {
  if (check.disabled) return;
  check.disabled = choose.disabled = reset.disabled = copy.disabled = action.disabled = true;
  check.textContent = '检测中…';
  manual.hidden = true;
  feedback.textContent = '';
  try {
    const method = path === undefined ? 'blender.check' : 'blender.setPath';
    const { blender, blenderPath, version, custom, native, uv, mcpVersion, mcpError } =
      await window.pluginBridge.invoke(method, { sessionId, path });
    if (path !== undefined) warning.textContent = '';
    const mcp = !mcpError && Boolean(mcpVersion);
    canLaunch = blender && native;
    statusRow('blender', blender, blender ? version || '已安装' : custom ? '路径失效' : '未找到');
    document.getElementById('blender').title = blenderPath || '';
    if (!remote) {
      choose.textContent = blender || custom ? '更换路径' : '选择路径';
      choose.title = windows ? '选择 blender.exe' : '选择 Blender.app';
      reset.hidden = !custom;
    }
    statusRow('native', native, native ? '已就绪' : '缺失 · 请检查插件');
    statusRow('uv', uv, uv ? '已安装' : '未找到');
    statusRow('mcp', mcp, mcpError ? (mcpVersion ? `${mcpVersion} · 接口检测失败` : '检测失败') : mcpVersion || '未安装');
    const tasks = [];
    if (!blender) tasks.push(custom ? '修复 Blender 路径' : '查找本机 Blender，未安装再安装');
    if (!native) tasks.push('修复原生窗口组件');
    if (!uv) tasks.push('安装 uv');
    if (!mcp) tasks.push(`用 uv tool ${mcpError ? '修复' : '安装最新稳定版'} Blender Lab 官方 blender-mcp（projects.blender.org/lab/blender_mcp，mcp 子目录）`);
    manual.value = tasks.length ? `请帮我配置 Blender 桥接：${tasks.join('，')}，完成后验证。` : '';
    copy.hidden = !tasks.length;
    copy.title = manual.value;
    if (canLaunch && !mcp) feedback.textContent = '安装 MCP 后，请重新启用插件以加载 AI 工具。';
  } catch (err) {
    feedback.textContent = err.message;
  } finally {
    check.disabled = choose.disabled = reset.disabled = false;
    copy.disabled = !manual.value;
    check.textContent = '重新检测';
    if (state === 'idle') action.disabled = !canLaunch;
  }
}

check.onclick = () => checkEnvironment();
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(manual.value);
  } catch {
    // 工作面板可能禁用异步剪贴板，保留选中的原文供手动复制。
    manual.hidden = false;
    manual.select();
    if (!document.execCommand('copy')) {
      feedback.textContent = remote ? '提示词已选中，请手动复制。' : `提示词已选中，按 ${windows ? 'Ctrl+C' : '⌘C'} 复制。`;
      return;
    }
    manual.hidden = true;
    copy.focus();
  }
  feedback.textContent = '已复制，粘贴到对话中即可。';
};

function size() {
  if (!windows) return [innerWidth, innerHeight, devicePixelRatio];
  if (!surface) return [0, 0, 0, 0, 0];
  const { hwnd, bounds: { x, y, width, height } } = surface;
  return [hwnd, x, y, width, height];
}
const labels = {
  idle: ['在此面板中打开原生工作区', '启动 Blender'],
  starting: ['正在连接本机窗口…', '取消吸附'],
  docked: ['已连接原生窗口', '恢复独立窗口'],
  free: ['工程仍在独立窗口中', '重新吸附'],
  other: ['另一个对话正在使用 Blender', '刷新状态'],
};
let state = 'idle';
let seq = 0;
let timer;
async function request(method = 'sync', extra = {}) {
  const id = ++seq;
  clearTimeout(timer);
  try {
    const result = await window.pluginBridge.invoke('blender.' + method, {
      sessionId, visible: windows ? shown : !document.hidden, size: size(), ...extra,
    });
    if (id !== seq) return;
    state = result.state;
    document.body.dataset.state = state;
    [info.textContent, action.textContent] = labels[state];
    if (state === 'idle' && setup.hidden) checkEnvironment();
    setup.hidden = state !== 'idle';
    warning.textContent = result.error || '';
  } catch (err) {
    if (id === seq) warning.textContent = err.message;
  } finally {
    if (id === seq) {
      if (state !== 'idle' && (!document.hidden || state === 'docked' || state === 'starting')) {
        timer = setTimeout(request, document.hidden && (!windows || !shown) ? 15000 : state === 'starting' ? 300 : 1200);
      }
      action.disabled = state === 'idle' && (check.disabled || !canLaunch);
    }
  }
}
if (!sessionId || !window.pluginBridge) {
  info.textContent = '请在助手工作面板中打开 Blender 插件';
} else if (remote) {
  // 同步和释放都会影响被控端当前窗口，远控面板只检测环境。
  info.textContent = '远控仅支持环境检测。请在被控端本机操作 Blender 原生窗口。';
  document.getElementById('environment').textContent = '被控端环境';
  choose.hidden = true;
  setup.hidden = false;
  checkEnvironment();
} else {
  action.hidden = false;
  file.accept = windows ? '.exe' : '.app';
  choose.onclick = () => file.click();
  file.onchange = () => {
    const selected = file.files[0];
    if (!selected) return;
    file.value = '';
    const path = window.pluginBridge.getDroppedFilePath(selected);
    if (path) checkEnvironment(path);
    else feedback.textContent = '无法读取文件路径，请重新选择。';
  };
  reset.onclick = () => checkEnvironment('');
  if (windows) {
    window.pluginBridge.on('view:native-surface', value => {
      shown = Boolean(value);
      if (value) surface = value;
      request();
    });
  }
  action.onclick = event => {
    if (state === 'other') return request();
    if (state === 'docked' || state === 'starting') return request('release');
    if (windows) {
      if (!shown) { warning.textContent = '未收到面板位置，请重新打开标签页'; return; }
      action.disabled = true;
      return request('dock', { dock: size() });
    }
    if (!event.detail) { warning.textContent = '请用鼠标或触控板点击以定位面板'; return; }
    action.disabled = true;
    request('dock', { dock: [screenX, screenY, outerWidth, outerHeight,
      event.screenX, event.screenY, event.clientX, event.clientY, ...size()] });
  };
  window.addEventListener('resize', () => request());
  document.addEventListener('visibilitychange', () => request());
  window.pluginBridge.on('view:tab-closed', () => request('release'));
  window.addEventListener('pagehide', () => request('release'));
  request();
}
