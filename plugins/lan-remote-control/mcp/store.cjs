"use strict";

const { randomBytes, randomUUID, createHash, timingSafeEqual } = require("node:crypto");
const fail = (code, message) => Object.assign(new Error(message), { code });
const secret = (prefix) => `${prefix}${randomBytes(32).toString("base64url")}`;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const equal = (left, right) => typeof left === "string" && typeof right === "string" && left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const MAX_CLIENTS = 64;
const initialPermissions = { read: true, messages: false, edit: false, terminal: false };
const empty = () => ({ version: 2, keys: [], grants: [], clients: [], tokens: [] });
const iso = () => new Date().toISOString();

function createStore({ read, write, onChange = () => {}, onPermissionsChange = () => {} }) {
  let data = empty();
  let loaded = false;
  let tail = Promise.resolve();
  let touchTimer;
  async function load() {
    if (loaded) return;
    const text = await read();
    if (text !== null && text !== undefined) {
      const value = JSON.parse(text);
      if (![1, 2].includes(value.version) || ![value.keys, value.grants, value.clients, value.tokens].every(Array.isArray)) throw fail("STORAGE_INVALID", "MCP 授权数据版本无效");
      if (value.version === 1) {
        for (const item of [...value.keys, ...value.grants]) {
          if (item.permission !== "read" && item.permission !== "write") throw fail("STORAGE_INVALID", "未知的旧 MCP 权限");
          item.permissions = { ...initialPermissions, messages: item.permission === "write" };
          delete item.permission;
        }
        value.version = 2;
      }
      data = value;
    }
    loaded = true;
  }
  function change(edit) {
    const result = tail.then(async () => {
      await load();
      const next = structuredClone(data);
      const result = edit(next);
      await write(JSON.stringify(next));
      data = next;
      return result;
    });
    tail = result.catch(() => {});
    return result;
  }
  function touch(record) {
    if (record.lastUsedAt && Date.now() - Date.parse(record.lastUsedAt) < 30_000) return;
    record.lastUsedAt = iso();
    if (!touchTimer) {
      touchTimer = setTimeout(() => { touchTimer = null; void change(() => {}).catch(() => {}); }, 30_000);
      touchTimer.unref?.();
    }
  }
  function name(value) {
    if (typeof value !== "string" || !value.trim() || value.length > 128) throw fail("INVALID_PARAMS", "请填写不超过 128 字符的名称");
    return value.trim();
  }
  return {
    load,
    // 与正常写入共用队列，仅重存已生效状态，不重放失败的授权或撤销操作。
    checkpoint: () => change(() => {}),
    list: () => ({ keys: data.keys.map(({ hash, ...item }) => item), grants: data.grants.map((item) => ({ ...item })) }),
    eventGrant: owner => data.tokens.some(token => token.grantId === owner && token.expiresAt > Date.now() && !token.used)
      ? data.grants.find(grant => grant.id === owner) : undefined,
    subscriptions: () => data.eventSubscriptions ?? [],
    editSubscriptions: (owner, edit) => change(next => {
      if (!next.grants.some(item => item.id === owner)) throw fail("FORBIDDEN", "授权已撤销");
      next.eventSubscriptions = (next.eventSubscriptions ?? []).filter(sub => sub.expires > Date.now());
      return edit(next.eventSubscriptions);
    }),
    async createKey(input) {
      return change((next) => {
        const key = secret("pi_key_");
        const item = { id: randomUUID(), name: name(input.name), key, hash: digest(key), permissions: { ...initialPermissions }, createdAt: iso(), lastUsedAt: null };
        next.keys.push(item);
        return { ...item, hash: undefined };
      });
    },
    async update(kind, input) {
      await change((next) => {
        const item = next[kind].find((item) => item.id === input.id);
        if (!item) throw fail("NOT_FOUND", "授权不存在");
        if (input.permissions !== undefined) {
          if (!input.permissions || typeof input.permissions !== "object" || Array.isArray(input.permissions)) throw fail("INVALID_PARAMS", "权限须为开关");
          for (const [flag, enabled] of Object.entries(input.permissions)) {
            if (!Object.hasOwn(initialPermissions, flag) || typeof enabled !== "boolean") throw fail("INVALID_PARAMS", "权限开关无效");
            item.permissions[flag] = enabled;
          }
        }
        if (kind === "keys" && input.name !== undefined) item.name = name(input.name);
      });
      if (input.permissions) onPermissionsChange(input.id, input.permissions);
    },
    async revoke(kind, id) {
      await change((next) => {
        next[kind] = next[kind].filter((item) => item.id !== id);
        next.tokens = next.tokens.filter((item) => item.grantId !== id);
        if (kind === "grants" && next.eventSubscriptions) next.eventSubscriptions = next.eventSubscriptions.filter(sub => sub.owner !== id);
      });
      onChange(id);
    },
    authorize(kind, token) {
      if (typeof token !== "string" || token.length > 512) return null;
      const hash = digest(token);
      if (kind === "key") {
        const item = data.keys.find((item) => equal(item.hash, hash));
        if (!item) return null;
        touch(item);
        return { actorId: item.id, permissions: item.permissions, expiresAt: null, kind };
      }
      const access = data.tokens.find((item) => item.type === "access" && equal(item.hash, hash) && item.expiresAt > Date.now());
      const item = access && data.grants.find((item) => item.id === access.grantId);
      if (!item) return null;
      touch(item);
      return { actorId: item.id, permissions: item.permissions, expiresAt: access.expiresAt, kind };
    },
    client: (id) => data.clients.find((item) => item.client_id === id),
    async registerClient(metadata) {
      return change((next) => {
        if (next.clients.length >= MAX_CLIENTS) {
          const activeClients = new Set(next.grants.map((item) => item.clientId));
          const dropIndex = next.clients.findIndex((item) => !activeClients.has(item.client_id));
          next.clients.splice(dropIndex >= 0 ? dropIndex : 0, 1);
        }
        const item = { ...metadata, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) };
        if (item.token_endpoint_auth_method !== "none") item.client_secret = secret("pi_client_");
        next.clients.push(item);
        return item;
      });
    },
    async grant(client) {
      return change((next) => {
        const item = { id: randomUUID(), clientId: client.client_id, name: client.client_name || "OAuth 客户端", permissions: { ...initialPermissions }, createdAt: iso(), lastUsedAt: null };
        next.grants.push(item);
        return item;
      });
    },
    async issue(grantId, clientId, resource, refreshHash) {
      let reusedGrant;
      const result = await change((next) => {
        const grant = next.grants.find((item) => item.id === grantId && item.clientId === clientId);
        if (!grant) throw fail("invalid_grant", "授权已撤销");
        if (refreshHash) {
          const previous = next.tokens.find((item) => item.type === "refresh" && equal(item.hash, refreshHash) && item.clientId === clientId && item.resource === resource);
          if (!previous || previous.expiresAt <= Date.now()) throw fail("invalid_grant", "刷新令牌已失效");
          if (previous.used) {
            next.tokens = next.tokens.filter((item) => item.grantId !== grantId);
            if (next.eventSubscriptions) next.eventSubscriptions = next.eventSubscriptions.filter(sub => sub.owner !== grantId);
            reusedGrant = grantId;
            return null;
          }
          previous.used = true;
        }
        next.tokens = next.tokens.filter((item) => item.expiresAt > Date.now());
        const access_token = secret("pi_oauth_");
        const refresh_token = secret("pi_refresh_");
        const record = { grantId, clientId, resource };
        next.tokens.push({ ...record, type: "access", hash: digest(access_token), expiresAt: Date.now() + 3600_000 });
        next.tokens.push({ ...record, type: "refresh", hash: digest(refresh_token), expiresAt: Date.now() + 30 * 86400_000, used: false });
        return { access_token, refresh_token, token_type: "Bearer", expires_in: 3600, scope: "mcp" };
      });
      if (reusedGrant) { onChange(reusedGrant); throw fail("invalid_grant", "刷新令牌已被使用，请重新授权"); }
      return result;
    },
    refresh: (token) => data.tokens.find((item) => item.type === "refresh" && equal(item.hash, digest(token))),
    async revokeToken(token, clientId) {
      const item = data.tokens.find((item) => equal(item.hash, digest(token)) && item.clientId === clientId);
      if (item) await this.revoke("grants", item.grantId);
    },
    async resetOAuth() {
      const ids = data.grants.map((item) => item.id);
      await change((next) => { next.grants = []; next.tokens = []; next.clients = []; delete next.eventSubscriptions; });
      for (const id of ids) onChange(id);
    },
    async close() {
      if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; await change(() => {}); }
      await tail;
    },
  };
}
module.exports = { createStore, fail, secret, digest, equal };
