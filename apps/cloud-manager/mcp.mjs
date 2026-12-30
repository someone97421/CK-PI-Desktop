import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import v2 from '../../plugins/lan-remote-control/mcp/index.cjs';
import { check } from './platform.mjs';
import { executor } from './executor.mjs';

// 无桌面钥匙串；复用 V2 的凭据格式，密钥只保存在管理卷，不下发到助手。
function credentials(platform, item, update) {
  const file = `${platform.dir}/mcp.key`;
  const site = Buffer.from(item.site);
  function key() {
    try { return readFileSync(file); }
    catch (error) {
      if (error.code !== 'ENOENT' || platform.instances.some(i => i.mcp?.sealed)) throw error;
      const bytes = randomBytes(32);
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      return bytes;
    }
  }
  return {
    read() {
      if (!item.mcp?.sealed) return null;
      const data = Buffer.from(item.mcp.sealed, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
      cipher.setAAD(site);
      cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
    },
    write(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key(), iv);
      cipher.setAAD(site);
      const body = Buffer.concat([cipher.update(text), cipher.final()]);
      update({ sealed: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64') });
    },
  };
}

const management = new Map([['instance_status', 'read'], ['instance_wake', 'messages'], ['instance_sleep', 'messages']]);

export function cloudMcp(platform, origin, open = executor) {
  const entries = new Map();
  const { power } = platform;
  const domain = item => `mcp-${item.site}.${origin.host}`;
  const enabled = item => item.mcp?.enabled && platform.user(item.ownerId)?.enabled;
  function entry(item) {
    if (entries.has(item)) return entries.get(item);
    const site = item.site;
    const base = `${origin.protocol}//${domain(item)}`;
    const https = origin.protocol === 'https:';
    const current = () => item.site === site && entries.get(item)?.connector === connector;
    function update(patch) {
      if (!current()) return; // 旧连接关闭时的访问时间回写不能覆盖新归属或新凭据。
      const previous = item.mcp;
      item.mcp = { ...previous, ...patch };
      try { platform.save(); } catch (error) { item.mcp = previous; throw error; }
    }
    const desktop = open(item, frame => {
      if (!current()) return;
      if (frame.disconnected) connector.onDesktopDisconnected();
      else if (frame.event) connector.onDesktopEvent(frame.event);
      else if (frame.ended && !item.sleeping) {
        // 在回调投递（含退避重试）结束前保持占用，避免读会话时反向唤醒。
        const release = power.hold(item);
        void connector.onTurnEnded(frame.ended).catch(() => console.warn(`实例 ${item.id} 事件投递失败`)).finally(release);
      }
    });
    async function status() {
      const state = item.sleeping ? 'sleeping' : (await platform.engine.status(item)).status;
      return { status: state, idleMinutes: item.idleMinutes ?? 0, nextWakeAt: item.sleeping?.nextWakeAt ?? null };
    }
    function adaptTools(tools) {
      const permissionFor = name => management.get(name) ?? tools.permissionFor(name);
      return {
        permissionFor,
        list(permissions) {
          const list = tools.list(permissions);
          for (const [name, flag] of management) if (permissions[flag]) {
            list.push({ name, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
              annotations: { readOnlyHint: flag === 'read', destructiveHint: false, idempotentHint: true, openWorldHint: false } });
          }
          return list;
        },
        async call(name, args, context) {
          const flag = permissionFor(name);
          const valid = () => {
            if (!current() || !enabled(item) || !flag) return false;
            const actor = context.authorize ? context.authorize() : connector.store.eventGrant(context.actorId);
            return actor?.permissions[flag] === true;
          };
          check(valid(), '工具不存在或当前连接没有权限', 403);
          if (management.has(name)) {
            check(args && typeof args === 'object' && !Array.isArray(args) && !Object.keys(args).length, '管理工具不接受参数');
            if (name === 'instance_status') return status();
            if (name === 'instance_sleep') { await power.sleep(item, false, valid); return status(); }
            return power.use(item, valid, async () => {
              const result = await status();
              check(result.status === 'running', '仅可唤醒休眠实例，手动停止后请从管理中心启动', 409);
              return result;
            });
          }
          if (name === 'unsubscribe_run') return tools.call(name, args, context);
          return power.use(item, valid, async () => {
            await desktop.connect();
            check(valid(), '授权已变更', 403);
            return tools.call(name, args, context);
          });
        },
      };
    }
    const connector = v2.createConnector({
      desktop, adaptTools, getPort: () => Number(origin.port || (https ? 443 : 80)),
      getDataPath: () => `${platform.dir}/mcp/${site}`,
      config: { enabled: !!item.mcp?.enabled, allowLan: true, proxyMode: 'direct',
        oauthEnabled: https && !!item.mcp?.oauthEnabled, externalBaseUrl: https ? base : '' },
      credentials: credentials(platform, item, update),
      saveConfig: ({ enabled, oauthEnabled }) => update({ enabled, oauthEnabled }),
      async verifyCredentials(name, password) {
        try { return (await platform.login(name, password)).id === item.ownerId && current(); }
        catch { return false; }
      },
    });
    const result = { connector, desktop, keyUrl: `${base}/mcp`, oauthUrl: https ? `${base}/mcp/oauth` : null };
    entries.set(item, result);
    return result;
  }
  async function panel(item, { channel, input = {} }) {
    const { connector, desktop, keyUrl, oauthUrl } = entry(item);
    if (channel === 'mcp.configure') {
      check(typeof input.enabled === 'boolean' && typeof input.oauthEnabled === 'boolean', '请指定 MCP 开关');
      check(!input.oauthEnabled || oauthUrl, 'OAuth 需要 HTTPS');
      input = { enabled: input.enabled, oauthEnabled: input.oauthEnabled };
    }
    try {
      const { status } = await connector.panel(channel, input);
      if (!status.enabled) desktop.close();
      return { enabled: status.enabled, oauthEnabled: status.oauthEnabled, keyUrl, oauthUrl, ...connector.store.list() };
    } catch (error) {
      if (['INVALID_PARAMS', 'UNSUPPORTED', 'NOT_FOUND'].includes(error.code)) check(false, error.message);
      check(false, '云 MCP 凭据读写失败，请检查管理卷及密钥', 502);
    }
  }
  async function handle(req, res) {
    const item = platform.instances.find(i => domain(i) === req.headers.host);
    check(item && enabled(item), '云 MCP 入口未开放', 404);
    const { connector } = entry(item);
    const url = new URL(req.url, origin);
    check(await connector.handle(req, res, url), '未找到 MCP 入口', 404);
  }
  function invalidate({ instanceId, userId } = {}) {
    for (const [item, { connector, desktop }] of entries) {
      if ((instanceId || userId) && item.id !== instanceId && item.ownerId !== userId) continue;
      entries.delete(item);
      desktop.close();
      void connector.close().catch(() => console.warn(`实例 ${item.id} MCP 已关闭，最近访问时间未保存`));
    }
  }
  // 已授权的回调订阅需要接收网页或定时任务的完成事件，监听本身不唤醒实例。
  function watch() {
    for (const item of platform.instances) {
      if (item.sleeping || !enabled(item) || !item.mcp.oauthEnabled) continue;
      const { connector, desktop } = entry(item);
      void connector.initialize().then(() => {
        if (entries.get(item)?.connector === connector && connector.store.subscriptions().some(s => s.expires > Date.now())) {
          return desktop.connect();
        }
      }).catch(() => {});
    }
  }
  return { handle, panel, invalidate, watch, close: () => invalidate() };
}
