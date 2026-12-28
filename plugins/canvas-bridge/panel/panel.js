'use strict';
const el = id => document.getElementById(id);
const bridge = window.pluginBridge;
const remote = Boolean(bridge?.remoteOrigin);
const query = new URLSearchParams(remote ? bridge.query : location.search);
const sessionId = query.get('piSessionId');
const available = Boolean(bridge && sessionId);
const form = el('connection');
const frame = el('frame');
if (remote) frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-downloads');
const dock = el('dock');
const aim = el('aim');
const layer = el('pickLayer');
let state = { status: 'disconnected', profiles: [] };
let embed, context, ready = false, busy = false;
let lastProjectId = null;
const restoreKey = remote && `pi.canvas.project:${sessionId}`;
let reportFrame = 0, point, pointerId;
let hintTimer;
let queue = Promise.resolve();
const host = (channel, payload) => bridge.invoke(channel, { ...payload, sessionId });
const profile = id => state.profiles.find(item => item.id === id);

const panelTimeout = error => error.code === 'TIMEOUT' || error.message?.includes('plugin local.canvas-bridge did not answer call');

function hint(text = '', error = false, transient = ready && !error) {
  const target = el(el('workspace').hidden ? 'formHint' : 'canvasHint');
  target.textContent = text;
  target.classList.toggle('error', error);
  clearTimeout(hintTimer);
  if (target.id !== 'canvasHint') return;
  el('canvasNotice').hidden = !text;
  if (text && transient) hintTimer = setTimeout(() => hint(), 3000);
}
el('dismissHint').onclick = () => hint();
function controls() {
  el('fields').disabled = busy;
  el('connect').disabled = !available || !el('address').value.trim() || busy;
  el('credentials').hidden = form.elements.kind.value === 'local';
  el('grab').disabled = el('capture').disabled = aim.disabled = busy || !ready || !context?.projectId;
  el('refresh').disabled = el('reconnect').disabled = el('disconnect').disabled = busy && !embed;
  form.setAttribute('aria-busy', String(busy));
  el('workspace').setAttribute('aria-busy', String(busy || Boolean(embed && !ready && !embed.closed)));
}
function run(action) {
  queue = queue.then(async () => {
    busy = true;
    controls();
    try { await action(); }
    catch (error) {
      if (panelTimeout(error)) hint('画布响应超时，请查看操作结果', true, true);
      else hint(error.message || String(error), true);
    }
    finally { busy = false; controls(); }
  });
}
function selectProfile(item) {
  el('profiles').value = item?.id || '';
  el('address').value = item?.address || '';
  el('username').value = item?.username || '';
  form.elements.kind.value = item?.kind || 'auto';
  el('password').value = '';
  el('password').placeholder = item?.hasPassword ? '已记住密码，留空沿用' : '输入密码';
  controls();
}
el('profiles').onchange = () => selectProfile(profile(el('profiles').value));
form.oninput = event => {
  if ([el('address'), el('username')].includes(event.target)) {
    el('profiles').value = '';
    el('password').placeholder = '输入密码';
  }
  controls();
};

function canvasRect() {
  const rect = context?.rect;
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return null;
  const box = frame.getBoundingClientRect();
  const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
  const width = Math.min(box.width, rect.x + rect.width) - x;
  const height = Math.min(box.height, rect.y + rect.height) - y;
  return width > 0 && height > 0 ? { x: box.x + x, y: box.y + y, width, height } : null;
}
const dockArea = el('dockArea');
const grip = el('dockGrip');
let dockDrag, dockPosition;

function layoutDock(rect) {
  const box = frame.getBoundingClientRect();
  const bounds = rect || box;
  Object.assign(dockArea.style, {
    left: `${bounds.x - box.x}px`, top: `${bounds.y - box.y}px`,
    width: `${bounds.width}px`, height: `${bounds.height}px`,
  });
  const position = dockPosition || { x: 0.015, y: 0.5 };
  dock.style.setProperty('--dock-x', `${100 * position.x}%`);
  dock.style.setProperty('--dock-y', `${100 * position.y}%`);
  dock.classList.toggle('hint-left', position.x > 0.5);
}
function moveDock(left, top) {
  const area = dockArea.getBoundingClientRect();
  const fraction = (distance, space) => space > 0 ? Math.max(0, Math.min(1, distance / space)) : 0;
  dockPosition = {
    x: fraction(left - area.left, area.width - dock.offsetWidth),
    y: fraction(top - area.top, area.height - dock.offsetHeight),
  };
  layoutDock(canvasRect());
}
grip.onpointerdown = event => {
  if (event.button !== 0 || !event.isPrimary) return;
  const box = dock.getBoundingClientRect();
  dockDrag = { x: event.clientX - box.left, y: event.clientY - box.top };
  grip.setPointerCapture(event.pointerId);
};
grip.onpointermove = event => {
  if (dockDrag && grip.hasPointerCapture(event.pointerId)) moveDock(event.clientX - dockDrag.x, event.clientY - dockDrag.y);
};
grip.onlostpointercapture = () => { dockDrag = null; };
grip.onkeydown = event => {
  const step = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] }[event.key];
  if (!step) return;
  event.preventDefault();
  const box = dock.getBoundingClientRect();
  moveDock(box.left + step[0], box.top + step[1]);
};
function scheduleReport() {
  if (reportFrame) return;
  reportFrame = requestAnimationFrame(() => {
    reportFrame = 0;
    const current = embed, rect = canvasRect();
    layoutDock(rect);
    if (!current || current.closed || !context) return;
    // 拖动画布时只保留最新视口，避免网络延迟造成积压和旧状态反写。
    if (remote && current.reporting) { current.dirty = true; return; }
    current.reporting = true;
    host('canvas.context', { channel: current.channel, context, rect }).catch(error => {
      if (current !== embed || current.closed) return;
      if (panelTimeout(error)) console.warn('画布状态同步超时', error);
      else hint(error.message, true);
    }).finally(() => {
      current.reporting = false;
      if (current.dirty && current === embed && !current.closed) {
        current.dirty = false;
        scheduleReport();
      }
    });
  });
}
new ResizeObserver(scheduleReport).observe(frame);
window.addEventListener('resize', scheduleReport);
function updateContext(value) {
  if (!value || typeof value !== 'object') throw new Error('无法读取画布上下文');
  // 深链加载时会先收到空上下文；只有已打开的项目退出时才清空恢复目标。
  if (value.projectId || context?.projectId) {
    if (remote && context?.projectId !== value.projectId) {
      if (value.projectId) sessionStorage.setItem(restoreKey, `${state.channel}:${value.projectId}`);
      else sessionStorage.removeItem(restoreKey);
    }
    lastProjectId = value.projectId || null;
  }
  if (remote && (context?.projectId !== value.projectId || context?.pageId !== value.pageId)) {
    embed?.cancelCaptures(new Error('画布页面已切换'));
  }
  context = value;
  controls();
  frame.title = value.projectName || '项目画布';
  if (ready && value.projectId && !value.nodes?.length) hint('当前画布暂无节点');
  else if (ready && el('canvasHint').textContent === '当前画布暂无节点') hint();
  scheduleReport();
}
function closeEmbed() {
  cancelPick();
  embed?.close();
  embed = null;
  ready = false;
  context = null;
  frame.removeAttribute('src');
}
async function apply(next, restoreProject = null) {
  const previous = el('profiles').value;
  state = next;
  el('profiles').replaceChildren(new Option('新连接', ''), ...next.profiles.map(item =>
    new Option([item.address, item.username].filter(Boolean).join(' · '), item.id)));
  el('historyRow').hidden = !next.profiles.length;
  const selected = profile(next.activeProfileId || previous);
  if (selected && (next.status === 'connected' || !el('address').value || selected.id === previous)) selectProfile(selected);
  closeEmbed();
  lastProjectId = restoreProject;
  scheduleReport();
  const connected = next.status === 'connected';
  el('workspace').hidden = !connected;
  el('setup').hidden = connected;
  if (!connected) {
    hint(next.error || (next.status === 'error' ? '连接失败，请检查地址和账号' : ''), next.status === 'error');
    return;
  }
  frame.title = '项目画布';
  hint('正在打开画布…');
  const page = new URL(next.frameUrl, bridge.remoteOrigin);
  if (remote && (page.origin !== bridge.remoteOrigin || page.pathname !== '/' || !page.searchParams.has('__piCanvasTicket') ||
      !next.channel || page.searchParams.get('embedChannel') !== next.channel)) throw new Error('远程画布地址或通道无效，请同步更新远控插件和主程序');
  if (restoreProject) page.pathname = `/canvas/${encodeURIComponent(restoreProject)}`;
  const current = new CanvasEmbed(frame, page.href, next.channel, updateContext, message => {
    if (current !== embed) return;
    ready = false;
    context = null;
    cancelPick();
    scheduleReport();
    void host('canvas.context', { channel: current.channel, context: null, rect: null }).catch(() => {});
    hint(`${message}。可刷新页面或重新连接`, true);
    controls();
  }, () => {
    if (current !== embed || current.closed) return;
    ready = true;
    hint(context?.projectId && !context.nodes?.length ? '当前画布暂无节点' : '');
    controls();
  }, remote ? message => { if (current === embed) hint(message); } : null);
  embed = current;
}
form.onsubmit = event => {
  event.preventDefault();
  if (busy || !available) return;
  const kind = form.elements.kind.value;
  const options = { kind, address: el('address').value.trim() };
  if (el('profiles').value) options.profileId = el('profiles').value;
  if (kind === 'local') {
    options.username = '';
    options.password = '';
  } else {
    options.username = el('username').value.trim();
    if (el('password').value) options.password = el('password').value;
  }
  run(async () => { hint('正在连接画布…'); await apply(await host('canvas.connect', options)); });
};
function recover(reconnect) {
  const projectId = lastProjectId;
  const profileId = state.activeProfileId;
  // 先中止正在等待握手或节点定位的操作，恢复按钮不必排在超时之后。
  closeEmbed();
  controls();
  run(async () => {
    hint(reconnect ? '正在重新连接…' : '正在刷新画布…');
    if (reconnect) {
      try {
        await apply(await host('canvas.connect', { profileId }), projectId);
      } catch (error) {
        await apply({ status: 'error', profiles: state.profiles, activeProfileId: profileId, error: error.message });
      }
    } else {
      await host('canvas.context', { channel: state.channel, context: null, rect: null });
      await apply(remote ? await host('canvas.state') : state, projectId);
    }
  });
}
el('refresh').onclick = () => recover(false);
el('reconnect').onclick = () => recover(true);
el('disconnect').onclick = () => run(async () => {
  if (embed?.port) void embed.call('disconnect').catch(() => {});
  await apply(await host('canvas.disconnect'));
  el('address').focus();
});

function reference(method, params) {
  const current = embed;
  run(async () => {
    if (!current || current !== embed || !ready) return;
    const result = await current.call(method, params);
    if (!result?.nodes?.length) { hint('未抓取到节点'); return; }
    const { inserted } = await host('canvas.reference', { channel: current.channel, result });
    hint(inserted ? `已引用 ${result.nodes.length} 个节点` : '未插入引用', !inserted);
  });
}
el('grab').onclick = () => reference('selection.grab');
function localPoint(event) {
  const box = frame.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}
function showPoint(position) {
  point = position;
  const cursor = el('cursor');
  cursor.hidden = point.x < 0 || point.x >= frame.clientWidth || point.y < 0 || point.y >= frame.clientHeight;
  cursor.style.left = `${point.x}px`;
  cursor.style.top = `${point.y}px`;
}
function startPick(position) {
  layer.hidden = false;
  aim.setAttribute('aria-pressed', 'true');
  showPoint(position);
}
function cancelPick() {
  if (layer.hidden) return;
  layer.hidden = true;
  aim.setAttribute('aria-pressed', 'false');
  if (pointerId != null && aim.hasPointerCapture(pointerId)) aim.releasePointerCapture(pointerId);
  pointerId = null;
  point = null;
  aim.focus();
}
function finishPick(position) {
  const inside = position.x >= 0 && position.x < frame.clientWidth && position.y >= 0 && position.y < frame.clientHeight;
  cancelPick();
  if (inside) reference('node.grabAt', position);
}
aim.onpointerdown = event => {
  if (event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  aim.focus();
  pointerId = event.pointerId;
  aim.setPointerCapture(pointerId);
  startPick(localPoint(event));
};
aim.onpointermove = event => { if (event.pointerId === pointerId) showPoint(localPoint(event)); };
aim.onpointerup = event => { if (event.pointerId === pointerId) finishPick(localPoint(event)); };
aim.onlostpointercapture = aim.onpointercancel = event => { if (event.pointerId === pointerId) cancelPick(); };
aim.onclick = event => {
  if (event.detail !== 0) return;
  startPick({ x: Math.floor(frame.clientWidth / 2), y: Math.floor(frame.clientHeight / 2) });
  layer.focus();
};
layer.onclick = event => finishPick(localPoint(event));
layer.onkeydown = event => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); finishPick(point); return; }
  if (event.key === 'Tab') { cancelPick(); return; }
  const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
  if (!delta) return;
  event.preventDefault();
  const step = event.shiftKey ? 1 : 12;
  showPoint({ x: Math.max(0, Math.min(frame.clientWidth - 1, point.x + delta[0] * step)), y: Math.max(0, Math.min(frame.clientHeight - 1, point.y + delta[1] * step)) });
};
window.addEventListener('keydown', event => { if (event.key === 'Escape') cancelPick(); });
window.addEventListener('blur', cancelPick);

async function captureRemote() {
  const rect = canvasRect();
  if (!ready || !rect) throw new Error('当前没有可截图的画布区域');
  const box = frame.getBoundingClientRect();
  return embed.capture({ ...rect, x: rect.x - box.x, y: rect.y - box.y });
}

el('capture').onclick = () => run(async () => {
  if (remote) {
    await bridge.insertScreenshot(await captureRemote());
    hint('截图已加入当前对话');
    return;
  }
  const rect = canvasRect();
  if (!ready || !rect) throw new Error('当前没有可截图的画布区域');
  dock.hidden = true;
  let shot;
  try {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    shot = await host('view.capture', { viewId: 'canvas', rect });
  } finally {
    dock.hidden = false;
  }
  const result = await host('composer.insertAttachments', {
    attachments: [{ name: '画布截图.png', mimeType: shot.mimeType, data: shot.data }],
  });
  if (!result?.inserted) throw new Error('截图未插入，请确认桌面端支持附件追加接口');
  hint('截图已加入当前对话');
});

function openLocation(raw) {
  run(async () => {
    let target;
    try { target = JSON.parse(raw); } catch { throw new Error('无法读取画布定位信息'); }
    if (target?.disconnected === true) { await apply(await host('canvas.state')); return; }
    if (target?.approval) {
      const current = embed;
      if (!current || current.channel !== target.channel) throw new Error('请重新打开原画布后确认');
      await current.ready;
      const request = { channel: current.channel, approval: target.approval };
      const params = await host('canvas.claimApproval', request);
      if (!params) return;
      let flushed;
      try {
        if (current !== embed || context?.projectId !== params.projectId) throw new Error('请切回送审项目再确认');
        flushed = await current.call('confirmation.flush', params);
        if (current !== embed || context?.projectId !== params.projectId) throw new Error('画布页面已切换');
      } catch (error) {
        await host('canvas.finishApproval', { ...request, error: error.message });
        throw error;
      }
      await host('canvas.finishApproval', { ...request, flushed });
      return;
    }
    const { connectionId, projectId, nodeIds = [] } = target || {};
    if (!connectionId || !projectId || !Array.isArray(nodeIds)) throw new Error('画布定位信息不完整');
    if (!embed || embed.closed || embed.readyState === 'lost' || state.activeProfileId !== connectionId) {
      const saved = profile(connectionId);
      hint('正在连接引用所在的画布…');
      await apply(await host('canvas.connect', { profileId: connectionId, kind: saved?.kind || 'auto' }));
    }
    if (!embed || state.activeProfileId !== connectionId) throw new Error(state.error || '未连接到引用所在的画布');
    const current = embed;
    await current.ready;
    if (context?.projectId !== projectId) await current.call('project.open', { projectId });
    if (nodeIds.length) await current.call('node.focus', { projectId, nodeIds });
    hint('已定位到引用');
  });
}
if (available) {
  run(async () => {
    hint('正在读取连接…');
    const next = await host('canvas.state');
    const saved = remote && sessionStorage.getItem(restoreKey);
    const prefix = `${next.channel}:`;
    await apply(next, saved && saved.startsWith(prefix) ? saved.slice(prefix.length) : null);
  });
  const initial = query.get('piViewOpen');
  if (initial) openLocation(initial);
  bridge.on('view:open', payload => openLocation(payload.path));
  if (remote) bridge.bindCanvas(captureRemote, closeEmbed);
} else {
  hint(bridge ? '请从本地会话打开画布' : '预览模式 · 请在会话中连接画布');
}
controls();
