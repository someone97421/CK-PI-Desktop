import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CONFIG = '/data/cloud-env.json';
const ENV = '/data/env';
const NPM_PREFIX = '/data/env/node';
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const CACHE_PATHS = ['/data/cache/npm/_cacache', '/data/cache/pip', '/data/cache/uv'];
const RESERVED = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TZ', 'ENV', 'BASH_ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'LD_AUDIT', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CK_CLOUD_SECRET', 'PI_DESKTOP_DATA_DIR',
  'XDG_CONFIG_HOME', 'NPM_CONFIG_PREFIX', 'NPM_CONFIG_CACHE', 'PIP_CACHE_DIR', 'UV_CACHE_DIR',
  'PI_DESKTOP_SEED_WORKSPACE', 'VIRTUAL_ENV', 'DISPLAY', '__proto__',
]);
const defaultTimezone = () => process.env.TZ || 'Asia/Shanghai';
const defaultConfig = () => ({ timezone: defaultTimezone(), variables: {} });
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function checkTimezone(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_+.-]+(?:\/[A-Za-z0-9_+.-]+)*$/.test(value) || value.includes('..')) {
    throw new Error('timezone 必须是有效的 IANA 时区名，例如 Asia/Shanghai');
  }
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }).format(); }
  catch { throw new Error(`未知时区：${value}`); }
  return value;
}

function checkVariables(value) {
  if (!plain(value)) throw new Error('variables 必须是对象');
  for (const [key, item] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || RESERVED.has(key)) throw new Error(`环境变量名不允许使用：${key}`);
    if (typeof item !== 'string' || item.includes('\0')) throw new Error(`环境变量 ${key} 的值必须是不含 NUL 的字符串`);
  }
  return value;
}

async function readConfig() {
  try {
    const value = JSON.parse(await fs.readFile(CONFIG, 'utf8'));
    return { timezone: checkTimezone(value.timezone), variables: checkVariables(value.variables) };
  } catch (error) {
    if (error?.code === 'ENOENT') return defaultConfig();
    throw new Error(`环境配置 ${CONFIG} 损坏或不可读，请检查文件格式和权限`);
  }
}

async function saveConfig(value) {
  const temp = `${CONFIG}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, CONFIG);
  } finally { await fs.unlink(temp).catch(() => {}); }
}

const run = (file, args, timeout = 5000) => execFileAsync(file, args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 });
const MINOR_CODE = 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")';

async function venvBin(directory, minor) {
  try {
    const cfg = await fs.readFile(path.join(directory, 'pyvenv.cfg'), 'utf8');
    if (/^version\s*=\s*(\d+\.\d+)/m.exec(cfg)?.[1] !== minor) return null;
    const actual = (await run(path.join(directory, 'bin/python'), ['-I', '-c', MINOR_CODE])).stdout.trim();
    return actual === minor ? path.join(directory, 'bin') : null;
  } catch { return null; }
}

async function ensureVenv(directory, minor) {
  const existing = await venvBin(directory, minor);
  if (existing) return existing;
  try { await fs.lstat(directory); return null; } // 版本不兼容或已有目录原样保留，绝不删除用户环境。
  catch (error) { if (error?.code !== 'ENOENT') return null; }
  try {
    await run('/usr/bin/python3', ['-I', '-m', 'venv', directory], 120000);
    return path.join(directory, 'bin');
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {}); // 仅本次确认不存在后新建失败的目录
    console.error(`[cloud-env] Python venv 创建失败：${error.message}`);
    return null;
  }
}

const SHARED = '/opt/ck-shared';
const releaseDir = id => `${SHARED}/releases/${id}`;
const manifest = id => fs.readFile(`${releaseDir(id)}/manifest.json`, 'utf8').then(JSON.parse);

// 只在启动时读取一次发布指针。默认 venv 本身的包先于 .pth 中的目录，项目 .venv 不受影响。
async function activateShared(pythonBin, minor) {
  let id = '', warning = '';
  try {
    const pointer = await fs.readFile(`${SHARED}/current.json`, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const selected = pointer && JSON.parse(pointer).id;
    if (selected) {
      if (!/^v[0-9a-f]{12}$/.test(selected)) throw new Error('公共依赖版本号无效');
      const m = await manifest(selected);
      if (m.arch !== process.arch || m.nodeAbi !== process.versions.modules || m.python !== minor) {
        throw new Error(`公共依赖 ${selected} 与当前架构或解释器不兼容，请管理员重新构建`);
      }
      if (!pythonBin && m.packages.some(p => p.kind === 'python')) throw new Error('实例 Python 环境无法加载公共依赖');
      id = selected;
    }
  } catch (error) { warning = `公共库未启用：${error.message}`; }
  if (pythonBin) {
    const file = path.join(pythonBin, '..', 'lib', `python${minor}`, 'site-packages', 'zz-ck-cloud-shared.pth');
    if (id) {
      await fs.writeFile(file + '.new', `${releaseDir(id)}/python\n`);
      await fs.rename(file + '.new', file);
    } else await fs.rm(file, { force: true });
  }
  await fs.writeFile(`${ENV}/shared-release`, `${id}\n`);
  if (warning) console.warn(`[cloud-env] ${warning}`);
  return { id, warning, paths: id ? ['/opt/ck-tools/bin', `${releaseDir(id)}/python/bin`, `${releaseDir(id)}/node/node_modules/.bin`] : [] };
}

async function sharedStatus() {
  const id = process.env.CK_SHARED_RELEASE || null;
  if (!id) return { id, packages: [], warning: process.env.CK_SHARED_WARNING };
  const root = releaseDir(id);
  try {
    const { packages } = await manifest(id);
    const node = new Map();
    const python = new Map();
    if (packages.some(pkg => pkg.kind === 'python')) {
      const code = `import importlib.metadata as m,json,re
print(json.dumps([(re.sub('[-_.]+','-',d.name).lower(), d.version, str(d.locate_file(''))) for d in m.distributions() if d.name]))`;
      const result = await run(path.join(process.env.VIRTUAL_ENV, 'bin/python'), ['-I', '-c', code]);
      for (const [name, version, location] of JSON.parse(result.stdout)) {
        if (!python.has(name)) python.set(name, { actual: version, source: location === root + '/python' ? 'shared' : 'private' });
      }
    }
    for (const pkg of packages) {
      if (pkg.kind !== 'node' || pkg.nested) continue;
      const suffix = `node_modules/${pkg.name}/package.json`;
      for (const [source, dir] of [['private', `${NPM_PREFIX}/lib`], ['shared', `${root}/node`]]) {
        try {
          const { version } = JSON.parse(await fs.readFile(path.join(dir, suffix), 'utf8'));
          node.set(pkg.name, { source, actual: String(version) });
          break;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    return { id, packages: packages.map(pkg => {
      if (pkg.nested) return { ...pkg, source: 'shared' };
      const installed = (pkg.kind === 'python' ? python : node).get(pkg.name);
      return { ...pkg, source: 'missing', ...installed };
    }) };
  } catch { return { id, packages: [], warning: '无法读取公共依赖，请检查安装清单和实例环境' }; }
}

export async function startupEnvironment() {
  for (const dir of [`${ENV}/bin`, `${NPM_PREFIX}/bin`, '/data/cache/npm', '/data/cache/pip', '/data/cache/uv']) {
    await fs.mkdir(dir, { recursive: true });
  }
  try { await fs.access(CONFIG); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; await saveConfig(defaultConfig()); }
  const saved = await readConfig().catch(error => {
    console.warn(`[cloud-env] ${error.message}，使用默认设置，不覆盖原文件`);
    return defaultConfig();
  });
  const minor = (await run('/usr/bin/python3', ['-I', '-c', MINOR_CODE])).stdout.trim();
  const pythonBin = await ensureVenv(`${ENV}/python`, minor) || await ensureVenv(`${ENV}/python-${minor}`, minor);
  const shared = await activateShared(pythonBin, minor);
  const managed = new Set(['', `${ENV}/bin`, `${NPM_PREFIX}/bin`]);
  const base = (process.env.PATH || SYSTEM_PATH).split(':').filter((item) => !managed.has(item)
    && !/^\/data\/env\/python(?:-[\d.]+)?\/bin$/.test(item));
  const pathValue = [...new Set([...(pythonBin ? [pythonBin] : []), `${ENV}/bin`, `${NPM_PREFIX}/bin`, ...shared.paths, ...base])].join(':');
  await fs.writeFile(`${ENV}/path`, `${pathValue}\n`, { mode: 0o644 });
  return {
    ...saved.variables, PATH: pathValue, TZ: saved.timezone,
    CK_SHARED_RELEASE: shared.id, CK_SHARED_WARNING: shared.warning,
    ...(pythonBin && { VIRTUAL_ENV: path.dirname(pythonBin) }),
    NPM_CONFIG_PREFIX: NPM_PREFIX, NPM_CONFIG_CACHE: '/data/cache/npm',
    PIP_CACHE_DIR: '/data/cache/pip', UV_CACHE_DIR: '/data/cache/uv',
  };
}

const TOOLS = [
  ['python3', 'python3', '--version'], ['pip', 'pip3', '--version'], ['uv', 'uv', '--version'],
  ['node', 'node', '--version'], ['npm', 'npm', '--version'], ['git', 'git', '--version'],
  ['curl', 'curl', '--version'], ['wget', 'wget', '--version'], ['jq', 'jq', '--version'],
  ['ffmpeg', 'ffmpeg', '-version'], ['zip', 'zip', '-v'], ['unzip', 'unzip', '-v'],
  ['7z', '7z', 'i'], ['sqlite3', 'sqlite3', '--version'], ['rg', 'rg', '--version'],
];

function versionText(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = lines.find((item) => /\d+\.\d+/.test(item)) || lines[0] || '';
  return (line.match(/\d+\.\d+(?:\.\d+)?(?:[-+~][\w.-]+)?/)?.[0] || line).slice(0, 120);
}

async function probeTools() {
  const envPath = (await fs.readFile(`${ENV}/path`, 'utf8').catch(() => '')).split('\n')[0] || process.env.PATH || SYSTEM_PATH;
  return Promise.all(TOOLS.map(async ([name, command, arg]) => {
    try { return { name, version: versionText((await execFileAsync(command, [arg], { timeout: 4000, maxBuffer: 262144, env: { ...process.env, PATH: envPath } })).stdout) }; }
    catch { return { name, version: '' }; }
  }));
}

async function duRows(warnings) {
  const { stdout } = await run('/usr/bin/du', ['-0', '-x', '-B1', '--max-depth=3', '/data'], 60000).catch(error => {
    warnings.push('部分目录不可读或统计未完成，磁盘占用仅供参考');
    return { stdout: error.stdout || '' };
  });
  return stdout.split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    return [row.slice(tab + 1), Number(row.slice(0, tab))];
  });
}

async function clearCache() {
  for (const target of CACHE_PATHS) {
    const real = await fs.realpath(target).catch(() => null);
    if (real === target) await fs.rm(target, { recursive: true, force: true });
  }
  return {};
}

async function systemName() {
  try {
    const text = await fs.readFile('/etc/os-release', 'utf8');
    return text.match(/^PRETTY_NAME="?([^"\n]+)"?$/m)?.[1] || 'Linux';
  } catch { return 'Linux'; }
}

async function diagnose() {
  const home = process.env.HOME || '/data/home';
  const legacy = path.join(home, 'Downloads');
  const warnings = [];
  const [rows, tools, system, stat, writable, saved, shared] = await Promise.all([
    duRows(warnings),
    probeTools(), systemName(),
    fs.statfs('/data'),
    Promise.all(['/data', '/data/workspace', '/data/projects', '/data/uploads', '/data/downloads', '/data/outputs', ENV, NPM_PREFIX].map(async (p) => {
      try { await fs.access(p, constants.W_OK); return [p, true]; } catch { return [p, false]; }
    })),
    readConfig().catch(error => {
      warnings.push(error.message + '。当前显示默认值，保存将替换损坏的配置。');
      return defaultConfig();
    }),
    sharedStatus(),
  ]);
  const sizes = new Map(rows.map(([p, bytes]) => [path.resolve(p), bytes]));
  const size = (p) => sizes.get(p) || 0;
  const storage = {
    工作区: size('/data/workspace'), 我的项目: size('/data/projects'), 上传文件: size('/data/uploads'),
    下载文件: size('/data/downloads') + size(legacy), 输出文件: size('/data/outputs'),
    运行环境: size(ENV), 包缓存: size('/data/cache'),
    应用数据: Math.max(0, size(home) - size(legacy)),
  };
  storage.其他 = Math.max(0, size('/data') - Object.values(storage).reduce((a, b) => a + b, 0));
  return {
    system, arch: process.arch, activeTimezone: process.env.TZ, python: process.env.VIRTUAL_ENV,
    warnings, shared,
    timezone: saved.timezone, variables: saved.variables, tools, storage,
    free: Math.max(0, Number(stat.bavail) * Number(stat.bsize)),
    writable: Object.fromEntries(writable),
    cacheBytes: CACHE_PATHS.reduce((sum, p) => sum + size(p), 0),
  };
}

export async function environment(action, body = {}) {
  if (action === 'shared-release') {
    if (process.env.CK_SHARED_RELEASE === undefined) throw new Error('实例环境初始化未完成');
    return { id: process.env.CK_SHARED_RELEASE || null };
  }
  if (action === 'diagnose') return diagnose();
  if (action === 'configure') {
    if (!plain(body)) throw new Error('configure 入参必须是对象');
    await saveConfig({ timezone: checkTimezone(body.timezone), variables: checkVariables(body.variables) });
    return {};
  }
  if (action === 'clear-cache') return clearCache();
  throw new Error(`未知环境管理操作：${String(action)}`);
}
