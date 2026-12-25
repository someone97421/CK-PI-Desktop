const sessionId = new URLSearchParams(location.search).get('piSessionId');
const action = document.getElementById('action');
const info = document.getElementById('info');
const warning = document.getElementById('error');
const setup = document.getElementById('setup');
const check = document.getElementById('check');
const copy = document.getElementById('copy');
const feedback = document.getElementById('feedback');
const manual = document.getElementById('manual');
const requiredMcp = '1.0.3';
let canLaunch = true;

function statusRow(id, ok, text) {
  const row = document.getElementById(id);
  row.dataset.ok = ok;
  row.textContent = text;
}

async function checkEnvironment() {
  if (check.disabled) return;
  check.disabled = copy.disabled = true;
  check.textContent = '检测中…';
  manual.hidden = true;
  feedback.textContent = '';
  try {
    const { blender, native, uv, mcpVersion, mcpError } = await window.pluginBridge.invoke('blender.check', { sessionId });
    const mcp = !mcpError && mcpVersion === requiredMcp;
    canLaunch = blender && native;
    statusRow('blender', blender, blender ? '已安装' : '应用程序中未找到');
    statusRow('native', native, native ? '已就绪' : '缺失 · 请检查插件');
    statusRow('uv', uv, uv ? '已安装' : '未找到');
    const mismatch = mcpVersion && mcpVersion !== requiredMcp;
    statusRow('mcp', mcp, mismatch ? `${mcpVersion} · 需要 ${requiredMcp}` :
      mcpError ? '检测失败' : mcpVersion || '未安装');
    const tasks = [];
    if (!blender) tasks.push('将 Blender 安装到「应用程序」');
    if (!native) tasks.push('排查插件缺少 dock.dylib 的问题');
    if (!uv) tasks.push('安装 uv');
    if (!mcp) tasks.push(`用 uv tool ${mcpError || mcpVersion ? '修复' : '安装'} blender-mcp==${requiredMcp}`);
    manual.value = tasks.length ? `请帮我配置 Blender 桥接：${tasks.join('，')}，完成后验证。` :
      `请检查 Blender 桥接，按需安装 Blender、uv 和 uv tool 版 blender-mcp==${requiredMcp}，并验证。`;
    copy.title = manual.value;
    copy.disabled = false;
    if (canLaunch && !mcp) feedback.textContent = '可手动使用 Blender，AI 操控需安装匹配的 MCP。';
  } catch (err) {
    feedback.textContent = `检测失败：${err.message}`;
  } finally {
    check.disabled = false;
    check.textContent = '重新检测';
    if (state === 'idle') action.disabled = !canLaunch;
  }
}

check.onclick = checkEnvironment;
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(manual.value);
  } catch {
    // 工作面板可能禁用异步剪贴板，保留选中的原文供手动复制。
    manual.hidden = false;
    manual.select();
    if (!document.execCommand('copy')) {
      feedback.textContent = '提示词已选中，按 ⌘C 复制。';
      return;
    }
    manual.hidden = true;
    copy.focus();
  }
  feedback.textContent = '已复制，粘贴到对话中即可。';
};

const size = () => [innerWidth, innerHeight, devicePixelRatio];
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
      sessionId, visible: !document.hidden, size: size(), ...extra,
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
        timer = setTimeout(request, document.hidden ? 15000 : state === 'starting' ? 300 : 1200);
      }
      action.disabled = state === 'idle' && !canLaunch;
    }
  }
}
if (sessionId && window.pluginBridge) {
  action.onclick = event => {
    if (state === 'other') return request();
    if (state === 'docked' || state === 'starting') return request('release');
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
} else {
  info.textContent = '请在助手工作面板中打开 Blender 插件';
  action.hidden = true;
}
