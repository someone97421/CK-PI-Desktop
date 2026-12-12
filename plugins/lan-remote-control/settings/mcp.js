const byId = (id) => document.getElementById(id);
const panel = byId('mcp-panel');
const bridge = window.pluginBridge;
const feedback = byId('mcp-feedback');
const base = byId('mcp-base');
const proxyForm = byId('mcp-proxy');
const proxyMode = byId('mcp-proxy-mode');
const proxyUrl = byId('mcp-proxy-url');
const keyName = byId('mcp-name');
const switches = panel.querySelectorAll('.list-row [role="switch"]');
const tabs = [...document.querySelectorAll('.settings-tabs [role="tab"]')];
let status = null;
let busy = false;
let baseEdited = false;
let proxyEdited = false;
let pendingStatus = false;

function selectTab(selected) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).hidden = !active;
  }
  if (!panel.hidden && bridge) {
    if (busy) pendingStatus = true;
    else void invoke('mcp.status');
  }
}
for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const next = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
    selectTab(tabs[next]);
  });
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function notify(text, tone = 'neutral') {
  feedback.textContent = text;
  feedback.dataset.tone = tone;
}
function syncControls() {
  panel.setAttribute('aria-busy', String(busy));
  for (const node of panel.querySelectorAll('input,button,select')) node.disabled = busy || !status;
  const custom = proxyMode.value === 'custom';
  proxyUrl.hidden = !custom;
  proxyUrl.disabled = !custom || busy || !status;
  proxyForm.querySelector('button').disabled = busy || !status || (proxyMode.value === (status.proxyMode ?? 'system') && (!custom || proxyUrl.value.trim() === (status.proxyUrl ?? '')));
  byId('mcp-refresh').disabled = !bridge || busy;
  byId('mcp-external').querySelector('button').disabled = !status || busy || base.value.trim() === status.externalBaseUrl;
  byId('mcp-create').querySelector('button').disabled = !status || busy || !keyName.value.trim();
}
function button(text, label, action) {
  const node = element('button', 'row-action', text);
  node.type = 'button';
  node.setAttribute('aria-label', label);
  node.addEventListener('click', action);
  return node;
}
function copyRow(label, value) {
  const row = element('div', 'mcp-copy-row');
  const code = element('code', 'mcp-value', value);
  const copy = button('复制', `复制${label}`, async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      if (!document.execCommand('copy')) {
        notify('内容已选中，可使用系统复制快捷键。');
        return;
      }
    }
    notify(`${label}已复制。`, 'success');
    copy.textContent = '已复制';
    setTimeout(() => { copy.textContent = '复制'; }, 1400);
  });
  row.append(code, copy);
  return row;
}
function endpointGroup(title, endpoints, hint) {
  const group = element('div', 'mcp-group');
  group.append(element('h3', '', title));
  for (const { keyUrl, oauthUrl, address } of endpoints) {
    for (const [method, url] of [['Key', keyUrl], ['OAuth', oauthUrl]]) {
      if (!url) continue;
      group.append(element('div', 'row-label', [address, method].filter(Boolean).join(' · ')), copyRow(`${title} ${method} 地址`, url));
    }
  }
  if (group.childElementCount === 1) group.append(element('p', 'hint', hint));
  return group;
}
const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const logTime = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hour12: false });
const phases = {
  pending: '等待客户端换取令牌',
  issued: '已签发令牌，等待首次访问',
  connected: '已通过 MCP 认证',
  expired: '已失效，需重新关联',
};
const permissionOptions = [
  ['read', '可读', '查看项目、会话、模型、历史消息、日报和状态；读取文件及运行事件。OAuth 可接收完成事件。'],
  ['messages', '收发消息', '发送、排队、立即发送和答复；选择项目，管理会话、切换模型、停止或中止运行。'],
  ['edit', '编辑', '仅可编辑项目文件。'],
  ['terminal', '终端', '运行固定任务、查看任务输出并停止任务。'],
];
function record(entry, kind) {
  const isKey = kind === 'key';
  const name = entry.name || entry.clientId;
  const item = element('div', 'mcp-group');
  const heading = element('div', 'section-heading');
  heading.append(element('h3', '', name));
  if (!isKey) {
    const badge = element('span', 'badge', phases[entry.phase]);
    badge.dataset.tone = entry.phase === 'connected' ? 'online' : entry.phase === 'expired' ? 'error' : 'neutral';
    heading.append(badge);
  }
  item.append(heading);
  if (isKey) item.append(copyRow(`${name} 的 Key`, entry.key));
  else if (entry.clientId !== name) item.append(element('code', 'mcp-value', entry.clientId));
  const used = entry.lastUsedAt ? dates.format(new Date(entry.lastUsedAt)) : '尚未使用';
  item.append(element('p', 'hint', `创建于 ${dates.format(new Date(entry.createdAt))} · 最近使用：${used}`));
  const actions = element('div', 'mcp-actions');
  for (const [flag, label, hint] of permissionOptions) {
    const control = element('label', 'mcp-permission', label);
    const input = element('input', 'switch');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', `${name} 的${label}权限`);
    input.id = `mcp-${kind}-${entry.id}-${flag}`;
    input.checked = entry.permissions[flag];
    const tip = element('span', 'mcp-permission-tip', hint);
    tip.id = `${input.id}-tip`;
    tip.setAttribute('role', 'tooltip');
    input.setAttribute('aria-describedby', tip.id);
    input.addEventListener('change', () => void invoke(`mcp.${kind}.update`, { id: entry.id, permissions: { [flag]: input.checked } }, '权限已更新。'));
    control.append(input, tip);
    actions.append(control);
  }
  const revoke = button('撤销', `撤销${name}`, () => void invoke(`mcp.${kind}.revoke`, { id: entry.id }, '已撤销。'));
  revoke.classList.add('revoke');
  actions.append(revoke);
  item.append(actions);
  return item;
}
function render() {
  const badge = byId('mcp-state');
  badge.textContent = status.enabled ? '已启用' : '已关闭';
  badge.dataset.tone = status.error ? 'error' : status.enabled ? 'online' : 'neutral';
  for (const input of switches) input.checked = status[input.name];
  if (!baseEdited) base.value = status.externalBaseUrl || '';
  if (!proxyEdited) {
    proxyMode.value = status.proxyMode ?? 'system';
    proxyUrl.value = status.proxyUrl ?? '';
  }
  byId('mcp-endpoints').replaceChildren(
    endpointGroup('本机', [{ keyUrl: status.localUrl, oauthUrl: status.oauthUrl }], '暂无本机地址。'),
    endpointGroup('局域网', status.lanUrls, status.allowLan ? '暂无局域网地址。' : '局域网连接已关闭。'),
    endpointGroup('公网', [{ keyUrl: status.publicKeyUrl, oauthUrl: status.publicOAuthUrl }], '暂无公网地址。'),
  );
  for (const [list, count, entries, kind, empty] of [
    ['mcp-keys', 'mcp-key-count', status.keys, 'key', '暂无访问 Key。'],
    ['mcp-grants', 'mcp-client-count', status.grants, 'grant', '暂无授权记录。'],
  ]) {
    byId(count).textContent = String(entries.length);
    byId(list).replaceChildren(...(entries.length ? entries.map((entry) => record(entry, kind)) : [element('p', 'empty hint', empty)]));
  }
  const rows = status.oauthDiagnostics.map(({ at, stage, status: code, error }) => {
    const row = element('div', 'hint', `${logTime.format(at)} · ${stage} · HTTP ${code}${error ? ` · ${error}` : ''}`);
    if (code >= 400) row.dataset.tone = 'error';
    return row;
  });
  byId('mcp-diagnostics').replaceChildren(...(rows.length ? rows : [element('p', 'hint', '暂无连接记录。')]));
}
function unavailable(preview) {
  byId('mcp-state').textContent = preview ? '设置预览' : '读取失败';
  byId('mcp-state').dataset.tone = preview ? 'neutral' : 'error';
  for (const id of ['mcp-endpoints', 'mcp-keys', 'mcp-grants', 'mcp-diagnostics']) {
    byId(id).replaceChildren(element('p', 'empty hint', preview ? '连接主机后显示。' : '暂时无法读取。'));
  }
}
async function invoke(channel, payload = {}, success = '') {
  if (!bridge || busy) return;
  const focusedId = document.activeElement.closest('.mcp-permission') ? document.activeElement.id : null;
  busy = true;
  syncControls();
  notify('正在处理…');
  try {
    const result = await bridge.invoke(channel, payload);
    if (result.status) status = result.status;
    if (!result.ok) throw new Error(result.error.message);
    if ('externalBaseUrl' in payload) baseEdited = false;
    if ('proxyMode' in payload) proxyEdited = false;
    if (channel === 'mcp.key.create') keyName.value = '';
    notify(status.error || success, status.error ? 'error' : 'success');
  } catch (error) {
    notify(error instanceof Error ? error.message : String(error), 'error');
  } finally {
    if (status) render(); else unavailable(false);
    busy = false;
    syncControls();
    if (focusedId && !panel.hidden && document.activeElement === document.body) byId(focusedId)?.focus({ preventScroll: true });
    if (pendingStatus && !panel.hidden) {
      pendingStatus = false;
      void invoke('mcp.status');
    }
  }
}
for (const input of switches) {
  input.addEventListener('change', () => void invoke('mcp.configure', { [input.name]: input.checked }, '设置已保存。'));
}
proxyForm.addEventListener('input', () => {
  proxyEdited = true;
  proxyUrl.setCustomValidity('');
  syncControls();
});
proxyForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const payload = { proxyMode: proxyMode.value };
  if (proxyMode.value === 'custom') {
    const value = proxyUrl.value.trim();
    if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) {
      proxyUrl.setCustomValidity('请输入完整的 HTTP 或 HTTPS 代理地址。');
      proxyUrl.reportValidity();
      return;
    }
    payload.proxyUrl = value;
  }
  void invoke('mcp.configure', payload, '代理设置已保存。');
});
base.addEventListener('input', () => { baseEdited = true; syncControls(); });
keyName.addEventListener('input', syncControls);
byId('mcp-external').addEventListener('submit', (event) => {
  event.preventDefault();
  void invoke('mcp.configure', { externalBaseUrl: base.value.trim() }, '基础地址已保存。');
});
byId('mcp-create').addEventListener('submit', (event) => {
  event.preventDefault();
  if (keyName.value.trim()) void invoke('mcp.key.create', { name: keyName.value.trim() }, 'Key 已生成。');
});
byId('mcp-refresh').addEventListener('click', () => void invoke('mcp.refresh', {}, '状态已刷新。'));
if (!bridge) {
  unavailable(true);
  notify('预览模式 · 未连接插件服务');
}
syncControls();
