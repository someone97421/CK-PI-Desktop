'use strict';

const bridge = window.pluginBridge;
const connected = typeof bridge?.invoke === 'function';
const $ = id => document.getElementById(id);
let snapshot, timer, modelKey, optionKey;
let busy = '', error = '', linkError = '', chosen = '';

function hint(id, text) {
  const el = $(id);
  if (el.textContent !== text) el.textContent = text;
  el.hidden = !text;
}

let quotaRequest = 0, readingQuota = false;
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const resetDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function renderQuota(groups) {
  $('quota-groups').replaceChildren(...groups.map(({ name, buckets }) => {
    const row = document.createElement('div'), title = document.createElement('h3'), windows = document.createElement('div');
    row.className = 'quota-row'; windows.className = 'quota-windows';
    title.textContent = name === 'Gemini Models' ? 'Gemini' : name === 'Claude and GPT models' ? 'Claude / GPT' : name;
    for (const bucket of buckets) {
      const cell = $('quota-bucket').content.cloneNode(true);
      const label = bucket.window === 'weekly' ? '每周' : bucket.window === '5h' ? '5 小时' : bucket.window;
      cell.querySelector('.quota-window').textContent = label;
      cell.querySelector('strong').textContent = bucket.remaining === null ? '未知' : percent.format(bucket.remaining);
      const bar = cell.querySelector('progress');
      bar.setAttribute('aria-label', `${title.textContent} ${label}剩余额度`);
      if (bucket.remaining === null) bar.hidden = true; else bar.value = bucket.remaining;
      if (bucket.resetAt) cell.querySelector('small').textContent = `${resetDate.format(new Date(bucket.resetAt))} 重置`;
      windows.append(cell);
    }
    row.append(title, windows);
    return row;
  }));
}

async function refreshQuota() {
  const request = ++quotaRequest;
  readingQuota = true;
  $('quota-refresh').disabled = true;
  hint('quota-status', '正在读取…');
  try {
    const groups = await bridge.invoke('quota');
    if (request !== quotaRequest) return;
    renderQuota(groups);
    hint('quota-status', groups.length ? `更新于 ${new Date().toLocaleTimeString('zh-CN')}` : 'CLI 未提供额度分组。');
  } catch (cause) {
    if (request !== quotaRequest) return;
    renderQuota([]);
    hint('quota-status', cause.message || '额度读取失败。');
  } finally {
    if (request === quotaRequest) { readingQuota = false; render(); }
  }
}

function renderModels(catalog, selected, blocked) {
  const available = new Map(catalog.map(m => [m.id, m]));
  const all = new Map([...selected, ...available]);
  const key = JSON.stringify([...all.values()].map(m => [m.id, m.name, available.has(m.id)]));
  if (key !== modelKey) {
    modelKey = key;
    const rows = [...all.values()].map(m => {
      const row = document.createElement('label');
      row.className = 'row';
      row.title = m.id;
      const name = document.createElement('span');
      name.textContent = available.has(m.id) ? m.name : `${m.name}（不在当前列表）`;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = m.id;
      row.append(name, input);
      return row;
    });
    $('models').replaceChildren(...rows);
  }
  for (const input of $('models').querySelectorAll('input')) {
    input.checked = selected.has(input.value);
    input.disabled = blocked;
  }
  hint('count', all.size ? `已勾选 ${selected.size} 个` : busy === 'refresh' ? '正在读取模型…' : '暂无模型，请在 CLI 登录后刷新。');
  const options = [...catalog].sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)));
  const labels = options.map(m => [m.id, `${selected.has(m.id) ? '已勾选 · ' : ''}${m.name}（${m.id}）`]);
  const listKey = JSON.stringify(labels);
  if (listKey !== optionKey) {
    optionKey = listKey;
    if (!available.has(chosen)) chosen = '';
    $('target').replaceChildren(...(labels.length ? labels.map(([id, label]) => new Option(label, id)) : [new Option('暂无可测试模型', '')]));
    $('target').value = chosen || options[0]?.id || '';
  }
  $('target').disabled = blocked || !catalog.length;
  $('health').disabled = $('target').disabled;
}

function render() {
  const pending = snapshot?.loginState === 'pending';
  const health = snapshot?.health;
  const checking = health?.status === 'checking';
  const blocked = !connected || !!busy || pending || checking;
  const cli = snapshot?.cli;
  const cliStatus = { ready: '已安装', missing: '未找到 CLI', error: '检测失败', unknown: '尚未检测' };
  hint('cli', [cliStatus[cli?.status] || '尚未检测', cli?.version].filter(Boolean).join(' · '));
  $('unix').hidden = !!snapshot?.platform && !['darwin', 'linux'].includes(snapshot.platform);
  $('windows').hidden = !!snapshot?.platform && snapshot.platform !== 'win32';
  $('install').disabled = !connected;
  $('loginLink').hidden = !snapshot?.hasLoginLink;
  $('login-fallback').hidden = !!snapshot?.hasLoginLink;
  hint('login-status', pending ? '等待浏览器完成登录' : snapshot?.loginState === 'complete' ? 'CLI 登录已完成' : '');
  $('quota-refresh').disabled = !connected || !snapshot || pending || busy === 'login' || readingQuota;
  $('refresh').disabled = blocked;
  $('login').disabled = blocked || cli?.status === 'missing';
  $('sandbox').disabled = blocked || !snapshot;
  $('sandbox').checked = snapshot?.terminalSandbox === true;
  $('multiplier').disabled = blocked || !snapshot;
  if (snapshot && document.activeElement !== $('multiplier')) $('multiplier').value = snapshot.toolReportMultiplier;
  $('appeal').hidden = snapshot?.errorCode !== 'ACCOUNT_DISABLED' && health?.errorCode !== 'ACCOUNT_DISABLED';
  hint('error', linkError || error || snapshot?.error || '');
  const statuses = { idle: '尚未测试', checking: '正在测试', ok: '测试成功', failed: '测试失败' };
  hint('notice', !connected ? '当前为预览模式，请在应用内打开以操作本机 CLI。' : busy === 'refresh' ? '正在刷新本机模型…' : busy === 'state' && !snapshot ? '正在读取插件状态…' : '');
  const checked = health?.checkedAt ? new Date(health.checkedAt).toLocaleString('zh-CN') : '';
  hint('result', [statuses[health?.status] || '尚未测试', health?.model, checked, health?.message, health?.errorCode].filter(Boolean).join(' · '));
  $('result').dataset.status = health?.status || 'idle';
  $('health').textContent = checking || busy === 'health' ? '正在测试…' : '发送测试请求';
  renderModels(snapshot?.catalog ?? [], new Map((snapshot?.selectedModels ?? []).map(m => [m.id, m])), blocked);
}

function schedulePoll() {
  clearTimeout(timer);
  if (snapshot?.loginState !== 'pending' && snapshot?.health?.status !== 'checking') return;
  timer = setTimeout(() => void action('state'), 1000);
}

async function action(channel, payload) {
  if (busy) return;
  clearTimeout(timer);
  busy = channel;
  if (channel !== 'state') linkError = '';
  error = '';
  render();
  try {
    const previous = snapshot;
    snapshot = await bridge.invoke(channel, payload);
    if (snapshot.loginState === 'pending' && previous?.loginState !== 'pending') {
      ++quotaRequest; readingQuota = false; renderQuota([]); hint('quota-status', '等待登录完成');
    } else if (snapshot.loginState !== 'pending' && (!previous || previous.loginState === 'pending' || channel === 'login')) {
      void refreshQuota();
    }
    return true;
  } catch (cause) {
    error = cause.message || String(cause);
    return false;
  } finally {
    busy = '';
    render();
    schedulePoll();
  }
}

async function openExternal(channel) {
  linkError = '';
  try { await bridge.invoke(channel); }
  catch (cause) { linkError = cause.message || String(cause); }
  render();
}

$('quota-refresh').addEventListener('click', () => void refreshQuota());
for (const channel of ['install', 'loginLink', 'appeal']) $(channel).addEventListener('click', () => void openExternal(channel));
for (const channel of ['refresh', 'login']) $(channel).addEventListener('click', () => void action(channel));
$('models').addEventListener('change', ({ target }) => void action('model', { id: target.value, enabled: target.checked }));
$('target').addEventListener('change', ({ target }) => { chosen = target.value; });
$('health').addEventListener('click', () => void action('health', { model: $('target').value }));
$('sandbox').addEventListener('change', ({ target }) => void action('sandbox', { enabled: target.checked }));
$('multiplier').addEventListener('change', async ({ target }) => {
  const value = target.valueAsNumber;
  if (!(value > 0) || !Number.isFinite(value)) {
    error = '汇报间隔系数必须大于 0。';
    target.value = snapshot.toolReportMultiplier;
    render();
    return;
  }
  await action('toolReportMultiplier', { value });
  target.value = snapshot.toolReportMultiplier;
});
window.addEventListener('pagehide', () => clearTimeout(timer));

if (connected) {
  void bridge.invoke('app.getAppearance').then(({ base }) => { document.documentElement.dataset.base = base; }).catch(() => {});
  void action('state').then(ok => { if (ok) void action('refresh'); });
} else render();
