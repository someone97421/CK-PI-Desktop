const sessionId = new URLSearchParams(location.search).get('piSessionId');
const action = document.getElementById('action');
const info = document.getElementById('info');
const warning = document.getElementById('error');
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
    warning.textContent = result.error || '';
  } catch (err) {
    if (id === seq) warning.textContent = err.message;
  } finally {
    if (id === seq) {
      if (state !== 'idle' && (!document.hidden || state === 'docked' || state === 'starting')) {
        timer = setTimeout(request, document.hidden ? 15000 : state === 'starting' ? 300 : 1200);
      }
      action.disabled = false;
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
  window.addEventListener('pagehide', () => request('release'));
  request();
} else {
  info.textContent = '请在助手工作面板中打开 Blender 插件';
  action.hidden = true;
}
