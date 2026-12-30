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
const tabs = document.querySelectorAll('[data-tab]');
const probes = new Map();
const statusNames = { running:'运行中', stopped:'已停止', missing:'容器已移除', starting:'启动中', error:'异常' };
let state;
let tab = 'instances';
let busy = false;
let poll;
let toastTimer;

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

function notify(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 3200);
}

function signedOut(message = '') {
  state = null;
  tab = 'instances';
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
  if (autoEnter && !next.me.admin && next.instances.length === 1 && next.instances[0].status === 'running'
      && new URLSearchParams(location.search).get('manage') !== '1') {
    await enter(next.instances[0]);
  }
}

async function enter(item, files = false) {
  notify(`正在进入 ${item.name} · ${owner(item.ownerId)}`);
  const result = await api('enter', {id:item.id, files});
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
    hint((item ? '转移后新用户可访问原实例数据。' : '创建后将自动启动。') + '请告知用户：管理员可访问会话、文件和已登录的网页。')
  ], form => save('instance', {id:item?.id, name:form.get('name').trim(), ownerId:form.get('ownerId')}), item ? '保存' : '创建并启动');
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
  const report = [info.system, `${info.arch} · ${info.version} · ${info.activeTimezone}`, `Python: ${info.python || '未激活'}`,
    ...failures, ...info.tools.map(t => `${t.name}: ${t.version || '不可用'}`),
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
function instanceCard(item) {
  const { id, name, status, routes } = item;
  const running = status === 'running';
  const controls = box('actions');
  if (running) {
    controls.append(button('进入助手', node => run(node, () => enter(item), '进入中…'), 'primary'),
      button('我的文件',node => run(node, () => enter(item,true),'进入中…')),
      button('环境诊断',node => run(node, () => diagnostics(item),'检测中…')),
      button('重启', () => confirmAction(item,'restart','重启实例','将暂时断开连接，并中断正在执行的任务。')),
      button('停止', () => confirmAction(item,'stop','停止实例','将停止运行，保留数据。')));
  } else {
    controls.append(button(status === 'starting' ? '启动中…' : '启动', node => run(node, () => save('start',{id},'已请求启动'), '启动中…'), 'primary', status === 'starting'));
  }
  const card = el('article','panel-card', box('row',box('',box('badges',el('h3','',name),el('span',`badge badge-${({running:'success',starting:'warning',error:'error'})[status] || 'neutral'}`,statusNames[status])),
    hint(`所属用户 · ${owner(item.ownerId)}`)), controls),
    box('stats',stat('CPU',item.cpu == null ? '—' : `${item.cpu.toFixed(1)}%`),stat('内存',memory(item.memory)),
      stat('默认线路',routeName(routes.default)),stat('浏览器',routeName(routes.browser)),stat('模型',routeName(routes.model))));
  if (item.error) card.append(box('error',`最近错误：${item.error}`));
  const actions = box('actions',button('网络线路', () => editRoutes(item)),probeControl(item,true));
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

function render(animate = false) {
  const {me, instances, users, proxies} = state;
  if (tab === 'users' && !me.admin) tab = 'instances';
  $('#identity').textContent = me.name + (me.admin ? ' · 管理员' : '');
  for (const node of tabs) {
    node.hidden = node.dataset.tab === 'users' && !me.admin;
    if (node.dataset.tab === tab) {
      node.setAttribute('aria-current','page');
      $('#title').textContent = node.textContent;
    } else node.removeAttribute('aria-current');
  }
  const tools = $('#tools');
  tools.replaceChildren();
  const summary = $('#summary');
  summary.replaceChildren();
  const count = (label,n) => summary.append(el('span','',label,el('b','',n)));
  let empty, card;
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
    tab = node.dataset.tab;
    render(true);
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
  if (!state || busy || dialog.open || document.hidden || poll || list.contains(document.activeElement) || $('#tools').contains(document.activeElement)) return;
  poll = new AbortController();
  try {
    await refresh(false, poll.signal);
  } catch (err) {
    if (!poll.signal.aborted) $('#time').textContent = `自动刷新失败：${err.message}`;
  } finally {
    poll = null;
  }
}, 10000);
