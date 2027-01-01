import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function requireState(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

async function save(file, value, mode = 0o600) {
  await writeFile(file + '.new', JSON.stringify(value), { mode });
  await rename(file + '.new', file);
}

// 构建容器退出后才读产物，绝不沿构建输出中的符号链接读取管理中心文件。
async function artifact(dir, name) {
  let path = dir;
  for (const part of name.split('/')) {
    path = join(path, part);
    const entry = await lstat(path);
    requireState(entry.isDirectory() || entry.isFile(), '构建产物类型异常');
  }
  return readFile(path, 'utf8');
}

async function manifestOf(dir) {
  const m = JSON.parse(await artifact(dir, 'manifest.json'));
  requireState(typeof m.arch === 'string' && typeof m.python === 'string' && typeof m.nodeAbi === 'string' &&
    typeof m.nodeVersion === 'string' && Number.isSafeInteger(m.bytes) && Array.isArray(m.packages) &&
    m.packages.every(p => ['python', 'node'].includes(p.kind) && typeof p.name === 'string' &&
      typeof p.version === 'string' && typeof p.direct === 'boolean' && Array.isArray(p.commands) &&
      p.commands.every(c => typeof c === 'string')), '安装清单无效');
  return m;
}

// 只有 public 子目录会挂给实例；管理员原始清单和未发布的构建均留在外面。
export async function dependencyLibrary(root, engine, instances) {
  const records = join(root, 'records');
  const staging = join(root, 'staging');
  const published = join(root, 'public/releases');
  const pointer = join(root, 'public/current.json');
  await Promise.all([records, staging, published].map(path => mkdir(path, { recursive: true })));
  const releases = await Promise.all((await readdir(records)).filter(f => f.endsWith('.json')).map(async file => {
    const entry = JSON.parse(await readFile(join(records, file), 'utf8'));
    requireState(/^v[0-9a-f]{12}$/.test(entry.id) && file === `${entry.id}.json`, '公共依赖版本记录损坏');
    return entry;
  }));
  releases.sort((a, b) => b.createdAt - a.createdAt);
  let current = existsSync(pointer) ? JSON.parse(await readFile(pointer, 'utf8')).id : null;
  const record = id => join(records, `${id}.json`);
  const sourceFile = id => join(records, `${id}.source`);
  const output = id => existsSync(join(published, id)) ? join(published, id) : join(staging, id);

  // 构建本身不占管理操作队列。重启管理中心后按容器状态接续收尾，不重复安装。
  async function collect(entry) {
    const { id } = entry;
    const build = await engine.dependencyBuild(id);
    if (build?.running) { entry.log = build.log; return; }
    const result = { ...entry, log: build?.log || '', status: 'failed' };
    if (build?.ok) {
      try {
        result.manifest = await manifestOf(join(staging, id));
        result.status = 'ready';
        delete result.error;
      } catch { result.error = '构建未生成有效的安装清单'; }
    } else result.error ||= build?.error || '构建容器不存在，请重新构建';
    await save(record(id), result);
    Object.assign(entry, result);
    if (build) await engine.dependencyBuild(id, true);
    if (entry.status === 'failed') await rm(join(staging, id), { recursive: true, force: true });
  }
  function watch(entry) {
    const tick = async () => {
      try { await collect(entry); }
      catch (error) { console.error(`[公共依赖 ${entry.id}] ${error.message}`); }
      if (entry.status === 'building') setTimeout(tick, 3000).unref();
    };
    void tick();
  }
  for (const entry of releases) if (entry.status === 'building') watch(entry);

  async function build(source) {
    requireState(typeof source?.python === 'string' && typeof source.node === 'string' && source.files &&
      typeof source.files === 'object' && !Array.isArray(source.files) && Object.values(source.files).every(v => typeof v === 'string'), '请提供有效的依赖清单');
    const id = 'v' + randomBytes(6).toString('hex');
    const entry = { id, status: 'building', createdAt: Date.now(), log: '' };
    const dir = join(staging, id);
    await mkdir(dir);
    await save(sourceFile(id), source);
    await save(record(id), entry);
    releases.unshift(entry);
    try {
      await save(join(dir, 'request.json'), source, 0o644);
      await engine.buildDependencies(id, dir);
    } catch (error) { entry.error = error.message; }
    watch(entry);
  }

  return async ({ op, id, source }) => {
    const entry = releases.find(item => item.id === id);
    if (op === 'build') await build(source);
    else if (op === 'publish') {
      if (id !== null) {
        requireState(entry?.status === 'ready', '只能发布构建成功的版本');
        requireState(entry.manifest.arch === process.arch, '架构不匹配，请在本机重新构建');
        const dir = output(id);
        await manifestOf(dir);
        if (dir !== join(published, id)) await rename(dir, join(published, id));
      }
      await save(pointer, { id }, 0o644);
      current = id;
    } else if (op === 'source' || op === 'locks' || op === 'delete') {
      requireState(entry, '未找到公共依赖版本', 404);
      if (op === 'source') return JSON.parse(await readFile(sourceFile(id), 'utf8'));
      if (op === 'locks') {
        requireState(entry.status === 'ready', '构建未成功');
        const files = {};
        for (const name of ['requirements.lock', 'node/package.json', 'node/package-lock.json']) {
          try { files[name.split('/').at(-1)] = await artifact(output(id), name); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return files;
      }
      requireState(id !== current && entry.status !== 'building', '当前发布版本或正在构建的版本不能清理', 409);
      if (existsSync(join(published, id))) {
        const pins = await Promise.all(instances.map(async item => {
          try { return await engine.sharedRelease(item); }
          catch { requireState(false, `无法确认「${item.name}」的环境，请稍后再清理`, 409); }
        }));
        requireState(!pins.includes(id), '仍有运行中的实例使用此版本，请在实例切换后清理', 409);
      }
      await engine.dependencyBuild(id, true);
      await rm(output(id), { recursive: true, force: true });
      await rm(sourceFile(id), { force: true });
      await rm(record(id));
      releases.splice(releases.indexOf(entry), 1);
    } else requireState(op === 'status', '未知公共依赖操作');
    return { current, releases };
  };
}
