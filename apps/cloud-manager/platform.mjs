import { createPower } from './power.mjs';
import { dependencyLibrary } from './dependencies.mjs';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const derive = promisify(scrypt);
export const random = (bytes = 32) => randomBytes(bytes).toString('hex');
export function check(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status });
}
const byId = (items, id) => items.find(item => item.id === id);
const visible = (me, instance) => me.admin || me.id === instance.ownerId;
const available = (proxy, owner) => proxy.ownerId ? proxy.ownerId === owner : !proxy.users.length || proxy.users.includes(owner);
const direct = () => ({ default: 'direct', browser: '', model: '' });
function nameOf(value) {
  check(typeof value === 'string' && value.trim(), '请填写名称');
  return value.trim();
}
async function passwordOf(password) {
  check(typeof password === 'string' && password, '请填写密码');
  const salt = random(16);
  return { salt, digest: (await derive(password, salt, 32)).toString('hex') };
}
function parseProxy(raw) {
  let url;
  try { url = new URL(raw); } catch { check(false, '代理地址无效'); }
  check(['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'].includes(url.protocol) && url.hostname &&
    !url.search && !url.hash && (!url.pathname || url.pathname === '/'), '请填写 HTTP(S) 或 SOCKS 代理地址');
  return url;
}

// 单管理进程原子保存平台元数据。实例的业务库只由实例本身读写。
export async function platform(dir, engine, admin, password) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = `${dir}/platform.json`;
  let data;
  function save() {
    writeFileSync(file + '.new', JSON.stringify(data), { mode: 0o600 });
    renameSync(file + '.new', file);
  }
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    data = { users: [{ id: random(12), name: nameOf(admin), admin: true, enabled: true, ...await passwordOf(password) }], instances: [], proxies: [] };
    save();
  }
  const { users, instances, proxies } = data;
  const power = createPower(engine, instances, save);
  const shared = await engine.sharedDirectory?.();
  const dependencies = shared && await dependencyLibrary(shared, engine, instances);
  const user = id => byId(users, id);
  function instance(me, id) {
    const item = byId(instances, id);
    check(item && visible(me, item), '未找到实例', 404);
    return item;
  }
  async function login(name, password) {
    const found = users.find(u => u.name === name);
    const item = found ?? users[0];
    const digest = item.digest;
    const result = await derive(typeof password === 'string' ? password : '', item.salt, 32);
    check(found?.enabled && users.includes(found) && digest === found.digest && timingSafeEqual(result, Buffer.from(digest, 'hex')), '账号或密码错误', 401);
    return found;
  }
  async function state(me) {
    const list = await Promise.all(instances.filter(i => visible(me, i)).map(async i => {
      let status;
      try { status = await engine.status(i); } catch { status = { status: 'error', error: '无法读取 Docker 状态' }; }
      if (!visible(me, i) || !instances.includes(i)) return null;
      return { id: i.id, name: i.name, ownerId: i.ownerId, routes: i.routes, ...status,
        idleMinutes: i.idleMinutes ?? 0, nextWakeAt: i.sleeping?.nextWakeAt ?? null,
        status: i.sleeping ? 'sleeping' : status.status, error: i.error || status.error };
    }));
    const accounts = users.filter(u => me.admin || u === me).map(({ id, name, admin, enabled }) => ({ id, name, admin, enabled }));
    return { me: accounts.find(u => u.id === me.id), users: accounts, instances: list.filter(Boolean),
      proxies: proxies.filter(p => me.admin || available(p, me.id)).map(({ id, name, ownerId, users, url }) =>
        ({ id, name, ownerId, users: me.admin ? users : [], scheme: new URL(url).protocol.slice(0, -1) })) };
  }
  async function applyRoutes(i, routes) {
    const resolve = id => {
      if (id === 'direct' || id === '') return id;
      const p = byId(proxies, id);
      check(p && available(p, i.ownerId), '该实例所属用户未获分配此线路');
      return p.url;
    };
    check(routes.default, '请选择默认线路');
    const config = { default: resolve(routes.default), browser: resolve(routes.browser), model: resolve(routes.model) };
    try { await engine.control(i, 'routes', config); } catch { check(false, '请确认实例已启动、网络配置有效后重试', 502); }
    i.routes = routes;
  }
  async function change(me, action, input, revoke) {
    const admin = () => check(me.admin, '需要管理员操作', 403);
    const { id } = input;
    if (action === 'dependencies') {
      admin();
      check(dependencies, '未挂载公共依赖卷，请更新管理中心的 Compose 配置', 503);
      return dependencies(input);
    }
    if (action === 'user' || action === 'delete-user') {
      admin();
      const item = user(id);
      check(!id || item, '未找到账号');
      if (action === 'delete-user') {
        check(item && !item.admin, '不能删除管理员');
        check(!instances.some(i => i.ownerId === id), '请先转移或移除名下实例');
        check(!proxies.some(p => !p.ownerId && p.users.includes(id)), '请先调整该账号的公共代理分配');
        revoke({ userId: id });
        users.splice(users.indexOf(item), 1);
        for (const p of proxies.filter(p => p.ownerId === id)) proxies.splice(proxies.indexOf(p), 1);
      } else {
        const name = nameOf(input.name);
        check(!users.some(u => u !== item && u.name === name), '账号已存在');
        const enabled = item?.admin || input.enabled !== false;
        const key = !item || input.password ? await passwordOf(input.password) : {};
        if (item) {
          Object.assign(item, { name, enabled }, key);
          if (!enabled || input.password) revoke({ userId: id });
        } else users.push({ id: random(12), name, enabled, admin: false, ...key });
      }
    } else if (action === 'instance') {
      admin();
      const name = nameOf(input.name);
      const ownerId = input.ownerId;
      check(user(ownerId), '请选择所属账号');
      if (id) {
        const item = instance(me, id);
        if (item.ownerId !== ownerId) {
          check(!proxies.some(p => Object.values(item.routes).includes(p.id) && !available(p, ownerId)), '请先更换为新用户可用的网络');
          revoke({ instanceId: id });
          item.site = random(12);
          delete item.mcp;
          power.touch(item);
          item.ownerId = ownerId;
        }
        item.name = name;
      } else {
        const item = { id: random(12), site: random(12), secret: random(), name, ownerId, routes: direct(), idleMinutes: 30 };
        instances.push(item);
        save(); // 在 Docker 产生资源前先记住归属，失败也能重试或清理。
        await power.exclusive(item, () => lifecycle(item, 'start'));
      }
    } else if (action === 'import') {
      const rows = String(input.text ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(parseProxy);
      check(rows.length, '每行填写一条代理地址');
      for (const url of rows) proxies.push({ id: random(12), ownerId: me.admin ? null : me.id, users: [], name: url.host, url: url.href });
    } else if (action === 'proxy' || action === 'delete-proxy') {
      const item = byId(proxies, id);
      check(!id || (item && (me.admin || item.ownerId === me.id)), '无权编辑此代理', 403);
      const linked = instances.filter(i => Object.values(i.routes).includes(id));
      if (action === 'delete-proxy') {
        check(item && !linked.length, '请先解除引用该代理的实例');
        proxies.splice(proxies.indexOf(item), 1);
      } else {
        const ownerId = item ? item.ownerId : me.admin ? null : me.id;
        const assigned = ownerId ? [] : input.users ?? [];
        check(Array.isArray(assigned) && assigned.every(user), '分配账号无效');
        const url = parseProxy(input.url || item?.url);
        const next = { id: item?.id ?? random(12), name: nameOf(input.name), users: assigned, ownerId, url: url.href };
        check(linked.every(i => available(next, i.ownerId)), '有实例仍在使用此分配');
        check(!linked.length || item.url === next.url, '请先切换引用实例的网络再修改代理地址');
        if (item) Object.assign(item, next); else proxies.push(next);
      }
    } else if (action === 'probe') {
      const p = byId(proxies, id);
      check(p && (me.admin || available(p, me.id)), '未找到线路');
      const candidates = instances.filter(i => visible(me, i) && available(p, i.ownerId))
        .sort((a, b) => Number(b.ownerId === me.id) - Number(a.ownerId === me.id));
      for (const item of candidates) {
        if ((await engine.status(item)).status === 'running') return engine.control(item, 'probe', { url: p.url });
      }
      check(false, '请先启动一台可使用该线路的助手');
    } else {
      const item = instance(me, id);
      if (['diagnose', 'configure', 'clear-cache'].includes(action)) {
        const config = action === 'configure' ? { timezone: input.timezone, variables: input.variables } : {};
        try { return await engine.control(item, action, config); }
        catch (error) { check(false, `环境操作失败，请确认助手已升级并运行：${error.message}`, 502); }
      }
      if (action === 'idle') {
        check(Number.isSafeInteger(input.idleMinutes) && input.idleMinutes >= 0, '请填写非负整数分钟');
        item.idleMinutes = input.idleMinutes;
        power.touch(item);
      } else if (action === 'sleep') {
        await power.sleep(item, false, () => me.enabled && visible(me, item));
      } else if (action === 'routes') {
        await applyRoutes(item, { default: input.default, browser: input.browser, model: input.model });
      } else if (action === 'probe-instance') return engine.control(item, 'probe', {});
      else if (action === 'logs') return { text: await engine.logs(item) };
      else {
        if (action === 'delete-instance' || action === 'remove') admin();
        check(['start', 'stop', 'restart', 'delete-instance', 'remove'].includes(action), '未知操作');
        await power.exclusive(item, async () => {
          if (action !== 'start') revoke({ instanceId: id });
          await lifecycle(item, action);
          if (action === 'delete-instance') {
            instances.splice(instances.indexOf(item), 1);
            revoke({ instanceId: id }); // 清理 Docker 移除期间重新建立的连接。
          }
        });
      }
    }
    save();
    return {};
  }
  async function lifecycle(item, action) {
    try {
      if (action === 'remove' || action === 'delete-instance') await engine.remove(item, action === 'delete-instance');
      if (action === 'stop' || action === 'restart') await engine.stop(item);
      if (action === 'start' || action === 'restart') await engine.start(item);
      delete item.sleeping;
      power.touch(item);
      delete item.error;
    } catch (error) {
      item.error = error.message;
      save();
      check(false, item.error, 502);
    }
  }
  return { login, state, change, instance, user, instances, power, save, dir, engine };
}
