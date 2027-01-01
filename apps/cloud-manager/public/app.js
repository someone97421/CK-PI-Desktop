'use strict';

const scheme = matchMedia('(prefers-color-scheme: light)');
const syncTheme = () => { document.documentElement.dataset.theme = scheme.matches ? 'light' : 'dark'; };
syncTheme();
scheme.addEventListener('change', syncTheme);

const $ = selector => document.querySelector(selector);
const login = $('#login');
const dialog = $('dialog');
const editor = $('#editor');
const list = $('#list');
const dependencyTab = el('button','btn btn-ghost','公共依赖');
dependencyTab.dataset.tab = 'dependencies';
dependencyTab.hidden = true;
$('nav').append(dependencyTab);
const tabs = document.querySelectorAll('[data-tab]');
const probes = new Map();
const statusNames = { running:'运行中', sleeping:'休眠中', stopped:'已停止', missing:'容器已移除', starting:'启动中', error:'异常' };
const canEnter = item => item.status === 'running' || item.status === 'sleeping';
let state;
let tab = 'instances';
let busy = false;
let poll;
let toastTimer;
let dependencies;

// 所有外部文本均通过 DOM 文本节点或表单值呈现。
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}
const box = (style, ...children) => el('div', style, ...children);
const hint = text => el('small', '', text);
const clock = () => new Date().toLocaleTimeString('zh-CN', { hour12:false });
const owner = id => state.users.find(user => user.id === id)?.name ?? (id === state.me.id ? state.me.name : '未知用户');
const routeName = id => !id ? '跟随默认' : id === 'direct' ? '直连' : state.proxies.find(p => p.id === id)?.name ?? '线路不可用';

function button(label, action, style = '', disabled = false) {
  const node = el('button', style === 'primary' ? 'btn btn-primary' : `btn btn-secondary ${style}`, label);
  node.type = 'button';
  node.disabled = disabled;
  node.onclick = () => action(node);
  return node;
}

function notify(text, persistent = false) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  if (!persistent) toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 3200);
}

function signedOut(message = '') {
  state = null;
  tab = 'instances';
  dependencies = null;
  probes.clear();
  dialog.close();
  list.replaceChildren();
  $('#tools').replaceChildren();
  $('#identity').textContent = $('#summary').textContent = $('#failure').textContent = '';
  $('#console').hidden = true;
  $('#welcome').hidden = false;
  $('#login .error').textContent = message;
  login.reset();
  notify('');
}

async function api(action, data, signal) {
  let res;
  try {
    res = await fetch(`/api/${action}`, {
      cache:'no-store', signal,
      ...(data && { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data) })
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error('无法连接管理中心，请检查网络后重试。');
  }
  if (res.status === 401 && action !== 'login') {
    signedOut(state ? '登录已失效，请重新登录。' : '');
    return;
  }
  const result = await res.json().catch(() => null);
  if (!res.ok) throw new Error(result?.error || `请求失败（${res.status}）`);
  if (!result) throw new Error('服务响应异常，请刷新重试。');
  return result;
}

// 只中止旧的状态读取，不重发结果未知的写请求。
async function run(trigger, task, pending = '处理中…') {
  if (busy) return;
  poll?.abort();
  busy = true;
  const feedback = dialog.open ? $('#editor .error') : state ? $('#failure') : $('#login .error');
  feedback.textContent = '';
  const label = trigger.textContent;
  trigger.textContent = pending;
  trigger.disabled = true;
  $('#console').inert = login.inert = true;
  editor.inert = dialog.open;
  try {
    await task();
  } catch (err) {
    const target = dialog.open ? $('#editor .error') : state ? $('#failure') : $('#login .error');
    target.textContent = err.message;
    target.scrollIntoView({ block:'nearest' });
  } finally {
    busy = false;
    $('#console').inert = login.inert = editor.inert = false;
    trigger.textContent = label;
    trigger.disabled = false;
  }
}

async function refresh(autoEnter = false, signal) {
  const next = await api('state', undefined, signal);
  if (!next || signal?.aborted) return;
  const first = !state;
  const changed = !signal || JSON.stringify(next) !== JSON.stringify(state);
  state = next;
  $('#welcome').hidden = true;
  $('#console').hidden = false;
  $('#time').textContent = `${clock()} 更新`;
  if (changed) render(first);
  if (tab === 'dependencies') {
    const data = await api('dependencies',{op:'status'},signal);
    if (data && !signal?.aborted && tab === 'dependencies') dependencies.update(data);
  }
  if (autoEnter && !next.me.admin && next.instances.length === 1 && canEnter(next.instances[0])
      && new URLSearchParams(location.search).get('manage') !== '1') {
    await enter(next.instances[0]);
  }
}

async function enter(item, files = false) {
  const sleeping = item.status === 'sleeping';
  const target = `${item.name} · ${owner(item.ownerId)}`;
  notify(sleeping ? `正在唤醒 ${target}，请稍候…` : `正在进入 ${target}`, sleeping);
  const result = await api('enter', {id:item.id, files}).finally(() => { if (sleeping) notify(''); });
  if (!result) return;
  const url = new URL(result.url, location.href);
  if (url.protocol !== location.protocol || !url.host.endsWith('.' + location.host)) throw new Error('助手入口地址异常。');
  // 一次性票据走表单正文，避免出现在历史、代理日志和引用地址里。
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = url.href;
  const ticket = document.createElement('input');
  Object.assign(ticket, {type:'hidden', name:'ticket', value:result.ticket});
  form.append(ticket);
  document.body.append(form);
  form.submit();
}

async function save(action, data, message = '已保存') {
  if (!await api(action, data)) return;
  dialog.close();
  probes.clear();
  notify(message);
  await refresh();
}

function field(label, name, value = '', options = {}) {
  const input = Object.assign(el('input','field-input'), { name, value, required:true, autocomplete:'off' }, options);
  return el('label','',label,input);
}
function check(text, name, checked, value = 'on') {
  const input = Object.assign(el('input',''), { type:'checkbox', name, checked, value });
  return el('label','check',input,text);
}
function select(label, name, choices, value) {
  const input = el('select','field-select');
  input.name = name;
  for (const [id, text] of choices) input.add(new Option(text, id, false, id === value));
  return el('label','',label,input);
}
function modal(title, fields, submit, label = '保存', danger = false) {
  poll?.abort();
  $('#heading').textContent = title;
  $('#fields').replaceChildren(...fields);
  $('#editor .error').textContent = '';
  const ok = $('#editor [type=submit]');
  ok.hidden = !submit;
  ok.textContent = label;
  ok.className = danger ? 'btn destroy' : 'btn btn-primary';
  $('#cancel').textContent = submit ? '取消' : '关闭';
  editor.onsubmit = event => {
    event.preventDefault();
    if (submit) run(ok, () => submit(new FormData(editor)));
  };
  if (!dialog.open) dialog.showModal();
  $('#fields input, #fields select, #fields textarea')?.focus();
}
$('#close').onclick = $('#cancel').onclick = () => dialog.close();
dialog.oncancel = event => { if (busy) event.preventDefault(); };
dialog.onclose = () => {
  if (dialog.open) return;
  $('#fields').replaceChildren();
  editor.onsubmit = null;
};

function confirmAction(item, action, label, description, danger = false) {
  const fields = [box('', `「${item.name}」${description}`)];
  if (action === 'delete-instance') {
    const ack = check('我确认永久删除此实例及其全部数据', 'confirmed', false);
    ack.querySelector('input').required = true;
    fields.push(ack);
  }
  modal(label, fields, () => save(action, {id:item.id}, `已执行：${label}`), label, danger);
}

function editUser(user) {
  const fields = [field('账号名', 'name', user?.name),
    field(user ? '新密码' : '初始密码', 'password', '', {
      type:'password', autocomplete:'new-password', required:!user, placeholder:user ? '留空不修改' : ''
    })];
  if (!user?.admin) fields.push(check('启用账号', 'enabled', user?.enabled ?? true), hint('停用只限制访问，不会停止实例任务。'));
  modal(user ? '编辑账号' : '新建账号', fields, form => save('user', {
    id:user?.id, name:form.get('name').trim(), password:form.get('password') || undefined,
    enabled:user?.admin || form.has('enabled')
  }));
}
function editInstance(item) {
  modal(item ? '编辑与转移实例' : '新建实例', [
    field('实例名称','name',item?.name),
    select('所属用户','ownerId',state.users.map(u => [u.id, u.name + (u.enabled ? '' : '（已停用）')]), item?.ownerId ?? state.me.id),
    hint((item ? '转移会清空云 MCP 授权，新用户可访问原实例数据。' : '创建后自动启动，默认空闲 30 分钟后休眠。') + '请告知用户：管理员可访问会话、文件和已登录的网页。')
  ], form => save('instance', {id:item?.id, name:form.get('name').trim(), ownerId:form.get('ownerId')}), item ? '保存' : '创建并启动');
}
function editIdle({id, name, idleMinutes}) {
  const presets = [0,15,30,60,180];
  const choices = presets.map(n => [String(n), n ? `${n} 分钟` : '永不']);
  const preset = presets.includes(idleMinutes);
  const mode = select('空闲多久后自动休眠','mode',[...choices,['custom','自定义']],preset ? String(idleMinutes) : 'custom');
  const custom = field('分钟数','minutes',preset ? '' : idleMinutes,{type:'number',min:1,step:1});
  const sync = () => { custom.hidden = custom.querySelector('input').disabled = mode.querySelector('select').value !== 'custom'; };
  mode.onchange = sync;
  sync();
  modal(`自动休眠 · ${name}`,[mode,custom,hint('休眠后进入助手或文件时会自动唤醒。')],
    form => save('idle',{id,idleMinutes:Number(form.get('minutes') ?? form.get('mode'))}));
}
function editProxy(proxy) {
  const shared = state.me.admin && !proxy?.ownerId;
  const fields = [field('线路名称','name',proxy?.name), field('代理 URL','url','',{
    type:'password', autocomplete:'new-password', required:!proxy, placeholder:proxy ? '留空保留原地址' : '协议://主机:端口'
  })];
  if (shared) fields.push(el('fieldset','',el('legend','','分配给用户（不选即所有人）'),
    ...state.users.map(u => check(u.name, 'users', proxy?.users.includes(u.id) ?? false, u.id))));
  modal(`${proxy ? '编辑' : '添加'}${shared ? '公共' : '私人'}线路`, fields, form => save('proxy', {
    id:proxy?.id, name:form.get('name').trim(), url:form.get('url').trim(), users:form.getAll('users')
  }));
}
function importProxies() {
  const area = Object.assign(el('textarea','field-textarea'), { name:'text', required:true, rows:6, autocomplete:'off', spellcheck:false });
  modal('批量导入公共线路', [el('label','','代理 URL，每行一条',area)],
    form => save('import', {text:form.get('text')}, '已导入线路'), '导入');
}
function editRoutes(item) {
  const available = state.proxies.filter(p => p.ownerId ? p.ownerId === item.ownerId : !p.users.length || p.users.includes(item.ownerId));
  function route(label, key) {
    const choices = [['direct','直连'], ...available.map(p => [p.id,`${p.name} · ${p.ownerId ? '私人' : '公共'}`])];
    if (key !== 'default') choices.unshift(['','跟随默认']);
    const value = item.routes[key] || choices[0][0];
    if (!choices.some(([id]) => id === value)) choices.push([value, '当前线路不可用']);
    return select(label, key, choices, value);
  }
  modal(`网络线路 · ${item.name}`, [route('实例默认','default'), route('浏览器','browser'), route('模型','model'),
    hint('保存后可实测浏览器出口。插件、终端和其他子进程不一定使用这些线路。')],
    form => save('routes',{id:item.id, ...Object.fromEntries(form)}));
}

function probeControl(item, instance = false) {
  const action = instance ? 'probe-instance' : 'probe';
  const key = action + ':' + item.id;
  const result = box('');
  result.setAttribute('role','status');
  function show() {
    const test = probes.get(key);
    result.className = test?.failed ? 'error' : 'probe';
    result.textContent = test?.text || '';
  }
  show();
  const test = button(instance ? '实测浏览器出口' : '检测线路', node => run(node, async () => {
    result.textContent = '';
    try {
      const data = await api(action, {id:item.id});
      if (data) probes.set(key, {text:`出口 ${data.ip} · ${data.ms} ms · ${clock()}`});
    } catch (err) {
      probes.set(key, {failed:true, text:`${clock()} 检测失败：${err.message}`});
    }
    show();
  }, '检测中…'), '', instance && item.status !== 'running');
  return box('actions',test,result);
}
function stat(label, value) { return el('span','',hint(label),value); }
function memory(bytes) {
  if (bytes == null) return '—';
  return bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(2)} GiB` : `${(bytes / 2 ** 20).toFixed(1)} MiB`;
}
async function diagnostics(item) {
  const id = item.id;
  const info = await api('diagnose', {id});
  if (!info) return;
  const total = Object.values(info.storage).reduce((a, b) => a + b, 0);
  const summary = box('stats', stat('助手版本',info.version),stat('架构', info.arch),
    stat('实例占用',memory(total)),stat('所在磁盘可用',memory(info.free)));
  const group = (title, entries) => el('fieldset','',el('legend','',title),box('stats',...entries));
  const dirs = Object.entries(info.writable);
  const failures = [...dirs.filter(([,ok]) => !ok).map(([path]) => `${path} 不可写`),
    ...info.tools.filter(t => !t.version).map(t => `${t.name} 不可用`)];
  failures.push(...info.warnings);
  if (!info.python) failures.push('Python 虚拟环境未激活');
  if (info.free < 1024 ** 3) failures.push('磁盘可用空间不足 1 GiB');
  const shared = info.shared;
  if (shared?.warning) failures.push(shared.warning);
  const sharedTitle = `公共依赖 · ${shared?.id || '未启用'}`;
  const report = [info.system, `${info.arch} · ${info.version} · ${info.activeTimezone}`, `Python: ${info.python || '未激活'}`,
    ...failures, ...info.tools.map(t => `${t.name}: ${t.version || '不可用'}`),
    ...(shared ? [sharedTitle, ...shared.packages.map(pkg => `${pkg.kind} ${pkg.name} ${pkg.version} · ${packageSource(pkg)}`)] : []),
    ...dirs.map(([p,ok]) => `${p}: ${ok ? '可写' : '不可写'}`),
    ...Object.entries(info.storage).map(([k,v]) => `${k}: ${memory(v)}`), `可用: ${memory(info.free)}`].join('\n');
  const copy = button('复制诊断结果', async node => {
    try { await navigator.clipboard.writeText(report); node.textContent = '已复制'; }
    catch { window.prompt('请手动复制诊断结果', report); }
  });
  const clear = button(`清理包缓存 · ${memory(info.cacheBytes)}`, node => run(node, async () => {
    if (!confirm('只清理 npm、pip 和 uv 下载缓存。请先等正在安装的依赖完成。')) return;
    if (await api('clear-cache', {id})) await diagnostics(item);
  }, '清理中…'), '', !info.cacheBytes);
  modal(`环境诊断 · ${item.name}`, [box('environment',hint(`${info.system} · ${info.activeTimezone}`),summary,
    box(failures.length ? 'error' : 'probe', failures.join('；') || '工具可用，工作目录可写'),
    group('存储分布', Object.entries(info.storage).map(([k,v]) => stat(k,memory(v)))),
    box('actions',clear,copy,button('重新检测', node => run(node, () => diagnostics(item), '检测中…'))),
    ...(shared ? [el('details','',el('summary','',`${sharedTitle} · ${shared.packages.length} 个包`),packageList(shared.packages,true))] : []),
    el('details','',el('summary','','工具版本与目录'),hint(`Python · ${info.python || '未激活'}`),
      group('工具',info.tools.map(t => stat(t.name,t.version || '不可用'))),
      group('目录',dirs.map(([p,ok]) => stat(p,ok ? '可写' : '不可写')))),
    button('设置时区与环境变量', () => editEnvironment(item,info), 'primary'))]);
}
function editEnvironment({id,name}, info) {
  const rows = box('variables');
  function addVariable(key = '', value = '') {
    const name = field('变量名','key',key,{placeholder:'NAME', spellcheck:false});
    const data = Object.assign(el('textarea','field-textarea'), {name:'value',rows:1,value,spellcheck:false,autocomplete:'off'});
    const row = box('env-row',name,el('label','','值',data),button('移除', () => row.remove()));
    rows.append(row);
  }
  for (const [key,value] of Object.entries(info.variables)) addVariable(key,value);
  modal(`环境设置 · ${name}`, [box('environment',
    field('时区','timezone',info.timezone,{placeholder:'Asia/Shanghai'}),rows,
    button('＋ 添加变量',() => addVariable()),hint('管理员和所属用户均可查看及修改。保存后手动重启实例生效。'))],
    form => {
      const values = form.getAll('value');
      const keys = form.getAll('key').map(k => k.trim());
      if (keys.length !== new Set(keys).size) throw new Error('变量名重复，请检查');
      const variables = Object.fromEntries(keys.map((key,i) => [key,values[i]]));
      return save('configure',{id,timezone:form.get('timezone').trim(),variables},'环境已保存，重启实例后生效');
    }, '保存环境');
}
function mcpValue(label, value, secret = false) {
  const code = el('code','',secret ? '••••••••' : value);
  const row = box('actions mcp-value',code);
  if (secret) row.append(button('显示', node => {
    const show = node.textContent === '显示';
    code.textContent = show ? value : '••••••••';
    node.textContent = show ? '隐藏' : '显示';
  }));
  row.append(button(`复制${label}`, async node => {
    try {
      await navigator.clipboard.writeText(value);
      node.textContent = '已复制';
      setTimeout(() => { node.textContent = `复制${label}`; }, 1400);
    } catch { window.prompt(`请手动复制${label}`,value); }
  }));
  return row;
}
async function manageMcp({id,name,ownerId}) {
  const request = (channel,input = {}) => api('mcp',{id,channel,input});
  const initial = await request('mcp.status');
  if (!initial) return;
  const panel = box('mcp');
  const keyName = field('Key 名称','keyName','',{maxLength:128,required:false,placeholder:'例如：工作电脑'});
  const input = keyName.querySelector('input');
  const create = button('创建 Key',node => update(node,'mcp.key.create',{name:input.value.trim()}),'primary',true);
  input.oninput = () => { create.disabled = !input.value.trim(); };
  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); create.click(); }
  };
  const reload = button('刷新',node => update(node,'mcp.status',{}));
  async function update(trigger,channel,data,toggle) {
    await run(trigger,async () => {
      const result = await request(channel,data);
      if (!result) return;
      if (trigger === create) input.value = '';
      renderPanel(result);
    },channel === 'mcp.status' ? '刷新中…' : '保存中…');
    input.oninput();
    if (!dialog.open) return;
    if ($('#editor .error').textContent) {
      if (toggle) toggle.checked = !toggle.checked;
      return;
    }
    if (toggle) editor.elements.namedItem(toggle.name)?.focus();
    else if (trigger === create) panel.querySelector('fieldset button')?.focus();
    else reload.focus();
  }
  function toggle(text,name,checked,channel,data) {
    const label = check(text,name,checked);
    const control = label.querySelector('input');
    control.onchange = () => update(reload,channel,data(control.checked),control);
    return label;
  }
  function record(entry,kind) {
    const permissions = {read:'可读',messages:'收发消息',edit:'编辑',terminal:'终端'};
    const options = Object.entries(permissions).map(([flag,text]) =>
      toggle(text,`${entry.id}-${flag}`,entry.permissions[flag],`mcp.${kind}.update`,
        checked => ({id:entry.id,permissions:{[flag]:checked}})));
    const revoke = button('撤销',node => {
      if (confirm(`确定撤销「${entry.name}」的访问权限？`)) update(node,`mcp.${kind}.revoke`,{id:entry.id});
    },'danger');
    const used = entry.lastUsedAt ? `上次使用 ${new Date(entry.lastUsedAt).toLocaleString('zh-CN')}` : '尚未使用';
    const group = el('fieldset','',el('legend','',entry.name),hint(used));
    if (kind === 'key') group.append(mcpValue(' Key',entry.key,true));
    group.append(box('row',box('actions',...options),revoke));
    return group;
  }
  function renderPanel({enabled,oauthEnabled,keyUrl,oauthUrl,keys,grants}) {
    const settings = box('actions',toggle('启用云 MCP','enabled',enabled,'mcp.configure',
      checked => ({enabled:checked,oauthEnabled})));
    if (oauthUrl) settings.append(toggle('启用 OAuth','oauthEnabled',oauthEnabled,'mcp.configure',
      checked => ({enabled,oauthEnabled:checked})));
    panel.replaceChildren(box('row',settings,reload),hint('开关和权限更改后立即保存。'),
      el('h3','','Key 接入'),mcpValue('地址',keyUrl),box('actions mcp-create',keyName,create),
      ...keys.slice().reverse().map(key => record(key,'key')),el('h3','','OAuth 授权'),
      hint(oauthUrl ? `使用所属用户「${owner(ownerId)}」的平台账号登录。` : 'OAuth 需要 HTTPS 地址。'));
    if (oauthUrl) panel.append(mcpValue('地址',oauthUrl));
    panel.append(...grants.map(grant => record(grant,'grant')));
    if (!grants.length) panel.append(hint('暂无 OAuth 授权'));
  }
  renderPanel(initial);
  modal(`云 MCP · ${name}`,[panel]);
}

function instanceCard(item) {
  const { id, name, status, routes } = item;
  const running = status === 'running';
  const controls = box('actions');
  if (canEnter(item)) {
    const pending = running ? '进入中…' : '唤醒中…';
    controls.append(button('进入助手', node => run(node, () => enter(item), pending), 'primary'),
      button('我的文件',node => run(node, () => enter(item,true),pending)));
    if (running) {
      controls.append(button('环境诊断',node => run(node, () => diagnostics(item),'检测中…')),
        button('重启', () => confirmAction(item,'restart','重启实例','将暂时断开连接，并中断正在执行的任务。')),
        button('休眠', node => run(node, () => save('sleep',{id},'已休眠'),'休眠中…')));
    } else {
      controls.append(button('唤醒',node => run(node, () => save('start',{id},'已请求唤醒'),'唤醒中…')));
    }
    controls.append(button('停止', () => confirmAction(item,'stop','停止实例','将保留数据，停止后需手动启动。')));
  } else {
    controls.append(button(status === 'starting' ? '启动中…' : '启动', node => run(node, () => save('start',{id},'已请求启动'), '启动中…'), 'primary', status === 'starting'));
  }
  const card = el('article','panel-card', box('row',box('',box('badges',el('h3','',name),el('span',`badge badge-${({running:'success',starting:'warning',error:'error'})[status] || 'neutral'}`,statusNames[status])),
    hint(`所属用户 · ${owner(item.ownerId)}`)), controls),
    box('stats',stat('CPU',item.cpu == null ? '—' : `${item.cpu.toFixed(1)}%`),stat('内存',memory(item.memory)),
      stat('默认线路',routeName(routes.default)),stat('浏览器',routeName(routes.browser)),stat('模型',routeName(routes.model)),
      stat('自动休眠',item.idleMinutes ? `空闲 ${item.idleMinutes} 分钟` : '永不')));
  if (item.nextWakeAt != null) card.querySelector('.stats').append(stat('下次唤醒',new Date(item.nextWakeAt).toLocaleString('zh-CN')));
  if (running) card.querySelector('.stats').append(stat('公共依赖',item.sharedRelease === undefined ? '状态未知' : item.sharedRelease || '未启用'));
  if (state.me.admin && item.sharedMounted === false && status !== 'missing') {
    card.append(hint('此容器未挂载公共依赖。请先「移除容器」保留数据，再启动实例。请勿选择「销毁数据」。'));
  }
  if (item.error) card.append(box('error',`最近错误：${item.error}`));
  const actions = box('actions',button('自动休眠', () => editIdle(item)),button('云 MCP', node => run(node, () => manageMcp(item),'读取中…')),
    button('网络线路', () => editRoutes(item)),probeControl(item,true));
  const management = box('actions');
  if (state.me.admin) {
    management.append(button('日志', node => run(node, async () => {
      const logs = await api('logs',{id});
      if (logs) modal(`运行日志 · ${name}`, [el('pre','',logs.text || '暂无日志')]);
    },'读取中…')), button('编辑与转移', () => editInstance(item)));
    if (status !== 'missing') management.append(button('移除容器', () => confirmAction(item,'remove','移除容器','将移除容器，保留数据。再次启动时会重建容器。',true)));
    management.append(button('销毁数据', () => confirmAction(item,'delete-instance','销毁数据',`属于 ${owner(item.ownerId)}。实例及会话、文件、登录状态都将被永久删除，无法撤销。`,true),'danger'));
  }
  card.append(box('row foot',actions,management));
  return card;
}
function userCard(user) {
  const count = state.instances.filter(i => i.ownerId === user.id).length;
  const actions = box('actions',button('编辑账号', () => editUser(user)));
  if (!user.admin) {
    actions.append(button(user.enabled ? '停用' : '启用', node => run(node, () => save('user', {
      id:user.id, name:user.name, enabled:!user.enabled
    },user.enabled ? '已停用访问，实例任务不受影响' : '已启用账号'))),
    button('删除账号', () => confirmAction(user,'delete-user','删除账号','将无法再登录。',true),'danger',count > 0));
  }
  return el('article','panel-card',box('row',box('',box('badges',el('h3','',user.name),el('span',user.enabled ? 'badge badge-success' : 'badge badge-neutral',user.enabled ? '已启用' : '已停用')),
    hint(`${user.admin ? '管理员' : '普通用户'} · ${count} 个实例${count && !user.admin ? ' · 删除账号前需先转移实例' : ''}`)),actions));
}
function proxyCard(proxy) {
  const actions = box('actions',probeControl(proxy));
  if (proxy.ownerId ? proxy.ownerId === state.me.id : state.me.admin) {
    actions.append(button('编辑', () => editProxy(proxy)), button('删除', () => confirmAction(proxy,'delete-proxy','删除线路','将不再可用，请先检查关联实例。',true),'danger'));
  }
  const scope = proxy.ownerId ? `私人 · ${owner(proxy.ownerId)}` : !state.me.admin ? '公共' :
    `公共 · ${proxy.users.length ? proxy.users.map(owner).join('、') : '所有人可用'}`;
  return el('article','panel-card',box('row',box('',box('badges',el('h3','',proxy.name),el('span','badge badge-neutral',proxy.scheme)),hint(scope)),actions));
}

function packageSource(pkg) {
  const origin = {shared:'公共库',private:'实例私有',missing:'未找到'}[pkg.source];
  return pkg.actual ? `${origin} · ${pkg.actual}` : origin;
}

function packageList(packages, diagnostic = false) {
  if (!packages.length) return hint('暂无安装包');
  const search = Object.assign(el('input','field-input'),{type:'search',placeholder:'搜索包名、版本或 CLI'});
  search.setAttribute('aria-label',search.placeholder);
  search.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) event.preventDefault(); };
  const kind = select('类型','kind',[['','全部'],['python','Python'],['node','Node']],'');
  const scope = select('依赖','scope',[['','全部'],['direct','直接'],['indirect','间接'],['cli','含 CLI']],'');
  const rows = box('package-rows');
  const count = hint('');
  count.setAttribute('role','status');
  function filter() {
    const text = search.value.trim().toLowerCase();
    const type = kind.lastChild.value;
    const mode = scope.lastChild.value;
    const matches = packages.filter(pkg => (!type || pkg.kind === type) &&
      (!mode || (mode === 'cli' ? pkg.commands.length : pkg.direct === (mode === 'direct'))) &&
      [pkg.name,pkg.version,...pkg.commands,pkg.actual || ''].some(value => value.toLowerCase().includes(text)));
    count.textContent = `${matches.length} / ${packages.length} 个包`;
    rows.replaceChildren(...matches.map(pkg => {
      const entry = box('package-row',box('',el('strong','',pkg.name),' ',pkg.version),
        hint(`${pkg.kind === 'node' ? 'Node' : 'Python'} · ${pkg.direct ? '直接' : '间接'}`),
        hint(pkg.commands.length ? `CLI · ${pkg.commands.join('、')}` : ''));
      if (diagnostic) entry.append(el('span',pkg.source === 'missing' ? 'error' : '',packageSource(pkg)));
      return entry;
    }));
    if (!matches.length) rows.append(hint('没有符合条件的安装包'));
    rows.scrollTop = 0;
  }
  search.oninput = kind.onchange = scope.onchange = filter;
  filter();
  return box('',box('actions package-filter',search,kind,scope,count),rows);
}

function exportManifest({id,manifest}) {
  return button('导出清单',trigger => run(trigger,async () => {
    const files = await api('dependencies',{op:'locks',id});
    if (!files) return;
    const link = el('a','');
    link.download = `dependencies-${id}.json`;
    link.href = URL.createObjectURL(new Blob([JSON.stringify({manifest,files},null,2)],{type:'application/json'}));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
  },'导出中…'));
}

// 编辑器独立于状态轮询，关闭后保留本次登录的草稿和附件。
function dependencyCenter() {
  const summary = box('actions');
  const currentCard = el('article','panel-card');
  const history = box('release-list');
  const panel = box('release-list',currentCard,el('h2','','版本历史'),history);
  currentCard.hidden = true;
  let activeId;
  const edit = button('编辑构建清单',trigger => {
    if (dirty || !activeId) openDraft();
    else loadDraft(trigger,activeId);
  },'primary');
  const python = Object.assign(el('textarea','field-textarea'),{rows:5,spellcheck:false,placeholder:'requests==2.32.3\nrich'});
  const node = Object.assign(el('textarea','field-textarea'),{rows:5,spellcheck:false,placeholder:'lodash@4.17.21\ntypescript'});
  const names = ['requirements.txt','pyproject.toml','requirements.lock','uv.lock','package.json','package-lock.json'];
  const picker = Object.assign(el('input',''),{type:'file',multiple:true,hidden:true,accept:'.txt,.toml,.lock,.json'});
  const filesView = box('release-list');
  const origin = hint('新清单');
  let files = {};
  let dirty = false;
  python.oninput = node.oninput = () => { dirty = true; };
  function showFiles() {
    filesView.replaceChildren(...Object.keys(files).map(name => {
      const remove = button('移除',() => { delete files[name]; dirty = true; showFiles(); },'danger');
      remove.setAttribute('aria-label',`移除 ${name}`);
      return box('row',name,remove);
    }));
  }
  const upload = button('添加文件',() => picker.click());
  picker.onchange = () => {
    const selected = Array.from(picker.files);
    picker.value = '';
    if (!selected.length) return;
    run(upload,async () => {
      const chosen = selected.map(file => file.name);
      if (selected.length === 1 && /^dependencies-.*\.json$/i.test(chosen[0])) {
        const data = JSON.parse(await selected[0].text());
        if (!data.files || !Object.entries(data.files).every(([name,text]) => names.includes(name) && typeof text === 'string')) {
          throw new Error('公共依赖清单格式无效');
        }
        if (!confirm('用导出的锁定清单替换当前草稿？')) return;
        fill({python:'',node:'',files:data.files});
        dirty = true;
        return;
      }
      const unknown = chosen.find(name => !names.includes(name));
      if (unknown) throw new Error(`不支持的文件：${unknown}`);
      if (new Set(chosen).size !== chosen.length) throw new Error('所选文件重名，请分别选择。');
      if (chosen.some(name => Object.hasOwn(files,name)) && !confirm('替换清单中已有的同名附件？')) return;
      const entries = await Promise.all(selected.map(async file => [file.name,await file.text()]));
      files = {...files,...Object.fromEntries(entries)};
      dirty = true;
      showFiles();
    },'读取中…');
  };
  function fill(source,id) {
    python.value = source.python;
    node.value = source.node;
    files = source.files;
    origin.textContent = id ? `基于 ${id}` : '新清单';
    dirty = false;
    showFiles();
  }
  function openDraft() {
    const reset = button('清空清单',() => {
      if (confirm('清空当前草稿与附件？已构建的版本不受影响。')) fill({python:'',node:'',files:{}});
    });
    modal('编辑构建清单',[box('row',origin,reset),hint('每行一个包，可批量粘贴。修改版本更新，删除条目卸载；附件中的依赖请修改原文件后重新添加。'),
      box('dependency-inputs',el('label','','Python',python),el('label','','Node',node)),
      box('actions',upload,picker,hint('可多选：'+names.join('、')+'，或单选导出的 dependencies-*.json')),filesView,
      hint('构建生成独立版本，成功后需手动发布。关闭后保留草稿，重新加载网页或退出登录会清空。')],async () => {
        const source = {python:python.value,node:node.value,files};
        if (await change({op:'build',source},'已提交构建，请查看版本历史')) {
          dirty = false;
          dialog.close();
          history.scrollIntoView({block:'start'});
        }
      },'构建新版本');
  }
  async function loadDraft(trigger,id) {
    if (dirty && !confirm(`用 ${id} 的清单替换未提交的草稿和附件？`)) return;
    let source;
    await run(trigger,async () => { source = await api('dependencies',{op:'source',id}); },'载入中…');
    if (source) { fill(source,id); openDraft(); }
  }
  function load(id) { return button('载入编辑',trigger => loadDraft(trigger,id)); }
  async function change(request,message) {
    const data = await api('dependencies',request);
    if (!data) return false;
    update(data);
    notify(message);
    return true;
  }
  const effect = '仅在实例下次启动时生效。';
  function publish(id,label) {
    return button(label,trigger => {
      if (confirm(`确定${label}${id ? ` ${id}` : ''}？${effect}`)) {
        run(trigger,() => change({op:'publish',id},`${label}成功，${effect}`));
      }
    },id ? 'primary' : '');
  }
  function manifestInfo(manifest) {
    return hint(`${manifest.arch} · Python ${manifest.python} · Node ${manifest.nodeVersion}（ABI ${manifest.nodeAbi}） · ${manifest.packages.length} 个包 · ${memory(manifest.bytes)}`);
  }
  function releaseCard(release,active,usage) {
    const {id,status,manifest,createdAt,log,error} = release;
    const current = id === active?.id;
    const [badge,text] = {building:['warning','构建中'],ready:['success','构建成功'],failed:['error','构建失败']}[status];
    const header = box('badges',el('h3','',id),el('span',`badge badge-${badge}`,current ? '已发布' : text));
    const actions = box('actions',load(id));
    if (manifest) actions.append(button('查看清单',() => modal(`安装清单 · ${id}`,[manifestInfo(manifest),packageList(manifest.packages),
      exportManifest(release)])));
    if (!current && status === 'ready') actions.append(publish(id,active && active.createdAt > createdAt ? '回滚至此版本' : '发布'));
    if (!current && status !== 'building' && !usage) actions.append(button('清理版本',trigger => {
      if (confirm(`永久删除未使用的版本 ${id} 及其构建清单？`)) run(trigger,() => change({op:'delete',id},'版本已清理'));
    },'danger'));
    const card = el('article','panel-card',box('row',header,actions),box('row',
      hint(`${new Date(createdAt).toLocaleString('zh-CN')} · ${usage} 个实例使用中`),manifest ? manifestInfo(manifest) : ''));
    if (error) card.append(box('error',error));
    const logs = el('details','',el('summary','','构建日志'),el('pre','',log || '暂无日志'));
    logs.open = status === 'building';
    logs.dataset.release = id;
    card.append(logs);
    return card;
  }
  let previous;
  function update({current,releases}) {
    activeId = current;
    const mounted = state.instances.map(instance => instance.sharedRelease);
    const signature = JSON.stringify([current,releases,mounted]);
    if (signature === previous) return;
    previous = signature;
    const active = releases.find(release => release.id === current);
    const bytes = releases.reduce((sum,r) => sum + (r.manifest?.bytes ?? 0),0);
    const inProgress = releases.filter(r => r.status === 'building').length;
    summary.replaceChildren(`共 ${releases.length} 个版本 · 总占用 ${memory(bytes)}`,hint(`发布、回滚或取消发布${effect}`));
    if (inProgress) summary.prepend(el('span','badge badge-warning',`${inProgress} 个构建中`));
    if (currentCard.hidden || currentCard.dataset.release !== (current || '')) {
      currentCard.hidden = false;
      currentCard.dataset.release = current || '';
      currentCard.replaceChildren(el('h2','','当前发布 · '+(current || '暂无')));
      if (active?.manifest) currentCard.append(manifestInfo(active.manifest),packageList(active.manifest.packages),
        box('actions',load(current),exportManifest(active),publish(null,'取消发布')));
      else currentCard.append(hint('编辑构建清单，或从版本历史中发布已构建成功的版本。'));
    }
    const previousLogs = new Map(Array.from(history.querySelectorAll('details'),logs => [logs.dataset.release,{
      open:logs.open, scrollTop:logs.lastChild.scrollTop, focused:logs.firstChild === document.activeElement
    }]));
    history.replaceChildren(...releases.map(release => releaseCard(release,active,mounted.filter(id => id === release.id).length)));
    for (const logs of history.querySelectorAll('details')) {
      const old = previousLogs.get(logs.dataset.release);
      if (!old) continue;
      logs.open = old.open;
      logs.lastChild.scrollTop = old.scrollTop;
      if (old.focused) logs.firstChild.focus({preventScroll:true});
    }
    if (!releases.length) history.append(box('empty','暂无构建记录'));
  }
  return {panel,summary,edit,update};
}

function render(animate = false) {
  const {me, instances, users, proxies} = state;
  const adminTab = name => name === 'users' || name === 'dependencies';
  if (!me.admin) {
    dependencies = null;
    if (adminTab(tab)) tab = 'instances';
  }
  $('#identity').textContent = me.name + (me.admin ? ' · 管理员' : '');
  for (const node of tabs) {
    node.hidden = adminTab(node.dataset.tab) && !me.admin;
    if (node.dataset.tab === tab) {
      node.setAttribute('aria-current','page');
      $('#title').textContent = node.textContent;
    } else node.removeAttribute('aria-current');
  }
  if (tab === 'dependencies' && dependencies?.panel.isConnected) return;
  const tools = $('#tools');
  tools.replaceChildren();
  const summary = $('#summary');
  summary.replaceChildren();
  const count = (label,n) => summary.append(el('span','',label,el('b','',n)));
  let empty, card;
  if (tab === 'dependencies') {
    dependencies ??= dependencyCenter();
    list.replaceChildren(dependencies.panel);
    tools.append(dependencies.edit);
    summary.append(dependencies.summary);
    return;
  }
  if (tab === 'instances') {
    card = instanceCard;
    empty = me.admin ? '暂无实例，点击「新建实例」开始。' : '还没有实例，请联系管理员分配。';
    if (me.admin) tools.append(button('＋ 新建实例', () => editInstance(), 'primary'));
    count('全部',instances.length);
    for (const [key,text] of Object.entries(statusNames)) {
      const n = instances.filter(item => item.status === key).length;
      if (n || key === 'running') count(text,n);
    }
    summary.append(hint('模型、浏览器等设置请进入助手后修改。'));
  } else if (tab === 'users') {
    card = userCard;
    empty = '暂无用户';
    tools.append(button('＋ 新建账号', () => editUser(), 'primary'));
    count('账号',users.length);
    count('已启用',users.filter(u => u.enabled).length);
    summary.append(hint('停用仅限制登录访问，不停止实例任务。'));
  } else {
    card = proxyCard;
    empty = '暂无可用线路，实例可使用直连。';
    if (me.admin) tools.append(button('批量导入',importProxies));
    tools.append(button(me.admin ? '＋ 添加公共线路' : '＋ 添加私人线路', () => editProxy(), 'primary'));
    count('公共',proxies.filter(p => !p.ownerId).length);
    count('私人',proxies.filter(p => p.ownerId).length);
    summary.append(hint('在「助手实例 → 网络线路」中选择出口。'));
  }
  list.classList.toggle('enter',animate);
  list.replaceChildren(...state[tab].map((item,index) => {
    const node = card(item);
    node.style.setProperty('--delay',`${Math.min(index,5) * 28}ms`);
    return node;
  }));
  if (!list.childElementCount) list.append(box('empty',empty));
}

for (const node of tabs) node.onclick = () => {
  if (node.dataset.tab !== tab) {
    poll?.abort();
    $('#failure').textContent = '';
    tab = node.dataset.tab;
    render(true);
    if (tab === 'dependencies') $('#refresh').click();
  }
};
$('#refresh').onclick = event => run(event.currentTarget, () => refresh(), '刷新中…');
$('#logout').onclick = event => run(event.currentTarget, async () => {
  if (await api('logout',{})) signedOut();
});
const signIn = $('#login [type=submit]');
const reveal = $('#reveal');
function showPassword(visible) {
  $('#password').type = visible ? 'text' : 'password';
  reveal.setAttribute('aria-label',visible ? '隐藏密码' : '显示密码');
  reveal.setAttribute('aria-pressed', String(visible));
}
reveal.onclick = () => showPassword($('#password').type === 'password');
login.onreset = () => showPassword(false);
signIn.textContent = '登录';
login.onsubmit = event => {
  event.preventDefault();
  run(signIn, async () => {
    await api('login',Object.fromEntries(new FormData(login)));
    login.reset();
    await refresh(true);
  }, '登录中…');
};
run(signIn, () => refresh(true), '正在连接…');

// 键盘操作和表单编辑期间保留焦点与未保存的输入。
setInterval(async () => {
  if (!state || busy || dialog.open || document.hidden || poll) return;
  const focused = document.activeElement;
  if (tab === 'dependencies' ? list.contains(focused) && focused.matches('button') : list.contains(focused) || $('#tools').contains(focused)) return;
  poll = new AbortController();
  try {
    await refresh(false, poll.signal);
  } catch (err) {
    if (!poll.signal.aborted) $('#time').textContent = `自动刷新失败：${err.message}`;
  } finally {
    poll = null;
  }
}, 10000);
