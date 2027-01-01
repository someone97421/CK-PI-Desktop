import http from 'node:http';
import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { chown, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

// 只对管理中心生成的实例 ID 操作。镜像、卷、命令、挂载和网络均不接受客户端输入。
const label = 'xyz.someone97421.cloud.instance';
export const host = agent => `ck-agent-${agent.id}`;
const net = agent => `ck-net-${agent.id}`;
const volume = agent => `ck-data-${agent.id}`;
const path = agent => `/containers/${host(agent)}`;

function docker(method, url, body, optional = false) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: '/var/run/docker.sock', path: '/v1.47' + url, method,
      headers: body ? { 'content-type': 'application/json' } : {}, signal: AbortSignal.timeout(65000) }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (optional && res.statusCode === 404) return resolve(null);
        if (res.statusCode >= 400) {
          const detail = res.statusCode === 404 && url.includes('/create') ? '，请先构建助手镜像' : '';
          return reject(new Error(`Docker ${method} ${url.split('?')[0]} 失败 (${res.statusCode})${detail}`));
        }
        if (url.includes('/logs?')) return resolve(raw);
        try { resolve(raw.length ? JSON.parse(raw) : null); } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(body && JSON.stringify(body));
  });
}

function owned(agent, resource) {
  const labels = resource?.Config?.Labels ?? resource?.Labels;
  if (resource && labels?.[label] !== agent.id) throw new Error('同名 Docker 资源不属于该实例');
  return resource;
}
const inspect = async agent => owned(agent, await docker('GET', `${path(agent)}/json`, null, true));

const sharedTarget = '/opt/ck-shared';
const buildLabel = 'xyz.someone97421.cloud.dependency-build';
let sharedVolume;
export async function sharedDirectory() {
  const self = await docker('GET', `/containers/${hostname()}/json`);
  const mount = self.Mounts.find(m => m.Destination === '/var/lib/ck-shared' && m.Type === 'volume' && m.RW);
  sharedVolume = mount?.Name;
  return mount?.Destination;
}

function sharedMount(subpath, target, readOnly) {
  return { Type: 'volume', Source: sharedVolume, Target: target, ReadOnly: readOnly,
    VolumeOptions: { NoCopy: true, Subpath: subpath } };
}

// 使用与实例相同的解释器和系统库，只授予本次暂存目录，不经过助手入口。
export async function buildDependencies(id, stagingDir) {
  await chown(stagingDir, 1000, 1000);
  const dir = `${sharedTarget}/releases/${id}`;
  const { Id } = await docker('POST', `/containers/create?name=ck-deps-${id}`, {
    Image: process.env.CLOUD_AGENT_IMAGE, Labels: { [buildLabel]: id }, User: '1000:1000',
    Entrypoint: ['/usr/bin/python3', '-I', '-u', '/opt/cloud/build-deps.py'], Cmd: [], WorkingDir: dir, Tty: true,
    Env: ['HOME=/tmp', 'NPM_CONFIG_PREFIX=/tmp/npm', 'NPM_CONFIG_CACHE=/tmp/npm-cache',
      'PIP_CACHE_DIR=/tmp/pip', 'UV_CACHE_DIR=/tmp/uv'],
    HostConfig: { Mounts: [sharedMount(`staging/${id}`, dir, false)],
      LogConfig: { Type: 'json-file', Config: { 'max-size': '2m', 'max-file': '1' } } },
  });
  await docker('POST', `/containers/${Id}/start`);
}

export async function dependencyBuild(id, remove = false) {
  const container = await docker('GET', `/containers/ck-deps-${id}/json`, null, true);
  if (!container) return null;
  if (container.Config.Labels?.[buildLabel] !== id) throw new Error('同名容器不属于该构建');
  const base = `/containers/${container.Id}`;
  if (remove) return docker('DELETE', `${base}?v=1`);
  const { Running, ExitCode, Status, OOMKilled } = container.State;
  const log = Status === 'created' ? '' : (await docker('GET', `${base}/logs?stdout=1&stderr=1&tail=120`))
    .toString().replaceAll('\r', '').replace(/(\w+:\/\/)[^/\s]+@/g, '$1***@').slice(-16000);
  return { running: Running, ok: Status === 'exited' && ExitCode === 0, log,
    error: OOMKilled ? '构建内存不足' : Status === 'created' ? '未能启动构建容器' : `构建退出码 ${ExitCode}` };
}

// 管理中心和 Docker 守护进程看到同一目录的不同路径。未指定宿主机目录时沿用普通命名卷。
const instancesDir = process.env.CLOUD_INSTANCES_DIR;
function instanceDir(agent) {
  if (!/^[a-f0-9]{24}$/.test(agent.id)) throw new Error('实例 ID 无效');
  return join('/var/lib/ck-instances', agent.id);
}

async function dataVolume(agent) {
  const data = owned(agent, await docker('GET', `/volumes/${volume(agent)}`, null, true));
  if (data && instancesDir && data.Options?.device !== join(instancesDir, agent.id)) {
    throw new Error('实例数据卷路径与部署配置不一致，请先核对挂载');
  }
  return data;
}

async function ensureVolume(agent, Labels) {
  if (await dataVolume(agent)) return;
  const config = { Name: volume(agent), Labels };
  if (instancesDir) {
    const dir = instanceDir(agent);
    await mkdir(dir, { recursive: true });
    if (await realpath(dir) !== dir) throw new Error('实例数据目录不是独立目录');
    await chown(dir, 1000, 1000);
    config.DriverOpts = { type: 'none', o: 'bind', device: join(instancesDir, agent.id) };
  }
  owned(agent, await docker('POST', '/volumes/create', config));
}

// 每个实例一张独立桥接网络，只有管理中心同时接入各网络；重建管理中心时重新接入。
export async function connect(agent) {
  const name = net(agent);
  const network = owned(agent, await docker('GET', `/networks/${name}`, null, true));
  if (!network) await docker('POST', '/networks/create', { Name: name, Driver: 'bridge', Labels: { [label]: agent.id } });
  if (!Object.keys(network?.Containers ?? {}).some(id => id.startsWith(hostname()))) {
    await docker('POST', `/networks/${name}/connect`, { Container: hostname() });
  }
}

export async function start(agent) {
  const current = await inspect(agent);
  await connect(agent);
  if (current?.State.Running) return;
  if (!current) {
    const Labels = { [label]: agent.id };
    await ensureVolume(agent, Labels);
    await docker('POST', `/containers/create?name=${host(agent)}`, {
      Image: process.env.CLOUD_AGENT_IMAGE, Labels,
      Env: [`CK_CLOUD_SECRET=${agent.secret}`, `TZ=${process.env.TZ || 'Asia/Shanghai'}`,
        `CK_CLOUD_PROBE_URL=${process.env.CK_CLOUD_PROBE_URL || ''}`],
      HostConfig: {
        NetworkMode: net(agent), ShmSize: 1024 ** 3,
        SecurityOpt: ['seccomp=' + readFileSync(new URL('./chromium-seccomp.json', import.meta.url), 'utf8')],
        Mounts: [{ Type: 'volume', Source: volume(agent), Target: '/data' },
          ...(sharedVolume ? [sharedMount('public', sharedTarget, true)] : [])],
        RestartPolicy: { Name: 'unless-stopped' },
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      },
    });
  }
  await docker('POST', `${path(agent)}/start`);
}

export async function stop(agent) {
  if ((await inspect(agent))?.State.Running) await docker('POST', `${path(agent)}/stop?t=45`);
}

export async function remove(agent, destroyData) {
  samples.delete(agent.id);
  await stop(agent);
  if (await inspect(agent)) await docker('DELETE', path(agent));
  if (!destroyData) return;
  const network = owned(agent, await docker('GET', `/networks/${net(agent)}`, null, true));
  if (network) {
    if (Object.keys(network.Containers ?? {}).some(id => id.startsWith(hostname()))) {
      await docker('POST', `/networks/${net(agent)}/disconnect`, { Container: hostname() });
    }
    await docker('DELETE', `/networks/${net(agent)}`);
  }
  const data = await dataVolume(agent);
  if (data) {
    await docker('DELETE', `/volumes/${volume(agent)}`);
    // 移除 bind 卷仅解除挂载，管理员明确销毁实例时还需清除对应的独立目录。
    if (instancesDir) await rm(instanceDir(agent), { recursive: true, force: true });
  }
}

export function ready(agent) {
  return fetch(`http://${host(agent)}:7878/api/health`, { signal: AbortSignal.timeout(2000), redirect: 'error' })
    .then(async r => r.ok && (await r.json()).result?.passwordConfigured).catch(() => false);
}

const mounted = current => current.Mounts.some(m => m.Destination === sharedTarget && m.Name === sharedVolume && !m.RW);
export async function sharedRelease(agent, current) {
  current ??= await inspect(agent);
  if (!current?.State.Running || !mounted(current)) return null;
  const result = await control(agent, 'shared-release', {});
  if (result.id !== null && typeof result.id !== 'string') throw new Error('无法确认实例公共库版本');
  return result.id;
}

const samples = new Map();
export async function status(agent) {
  const current = await inspect(agent);
  if (!current) return { status: 'missing' };
  const state = current.State;
  const sharedMounted = sharedVolume ? mounted(current) : undefined;
  if (!state.Running) return { sharedMounted, sharedRelease: null, status: state.ExitCode ? 'error' : 'stopped', error: state.ExitCode ? `退出码 ${state.ExitCode}` : '' };
  const [stats, healthy] = await Promise.all([
    docker('GET', `${path(agent)}/stats?stream=false&one-shot=true`),
    ready(agent),
  ]);
  const prev = samples.get(agent.id);
  const now = stats.cpu_stats;
  samples.set(agent.id, now);
  const elapsed = now.system_cpu_usage - prev?.system_cpu_usage;
  const used = now.cpu_usage.total_usage - prev?.cpu_usage.total_usage;
  const release = healthy && sharedMounted ? await sharedRelease(agent, current).catch(() => undefined) : null;
  const cpu = elapsed > 0 && used >= 0 ? Math.round(1000 * used / elapsed * (now.online_cpus || 1)) / 10 : null;
  const stalled = !healthy && Date.now() - Date.parse(state.StartedAt) > 120000;
  return { sharedMounted, sharedRelease: release, cpu, memory: stats.memory_stats.usage, status: healthy ? 'running' : stalled ? 'error' : 'starting',
    error: stalled ? '助手远控未就绪，请查看日志' : '' };
}

export async function logs(agent) {
  if (!await inspect(agent)) return '尚未创建容器';
  const raw = await docker('GET', `${path(agent)}/logs?stdout=1&stderr=1&tail=150`);
  let text = '';
  for (let i = 0; i + 8 <= raw.length;) {
    const size = raw.readUInt32BE(i + 4);
    text += raw.toString('utf8', i + 8, i + 8 + size);
    i += size + 8;
  }
  return text.replaceAll(agent.secret, '***').replace(/(\w+:\/\/)[^/\s]+@/g, '$1***@').slice(-65536);
}

export async function control(agent, action, body) {
  const response = await fetch(`http://${host(agent)}:7879/${action}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(action === 'diagnose' ? 90000 : action === 'shared-release' ? 2000 : 20000),
    headers: { authorization: `Bearer ${agent.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new Error(failure?.error || '实例控制接口不可用');
  }
  const result = await response.json();
  if (action === 'probe') return { ip: result.ip, ms: result.ms };
  return result;
}
