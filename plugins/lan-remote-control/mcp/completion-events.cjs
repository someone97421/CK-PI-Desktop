"use strict";

const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { digest, fail } = require("./store.cjs");
const { callbackUrl, signingKey, post, verify } = require("./webhook.cjs");
const name = "agent.completed";
const sessionIdSchema = { type: "string", minLength: 1, maxLength: 256, description: "要监听的桌面会话 ID" };
const definition = {
  name, description: "指定桌面会话中的一轮成功完成。", delivery: ["webhook"],
  inputSchema: { type: "object", properties: { sessionId: sessionIdSchema }, required: ["sessionId"], additionalProperties: false },
  payloadSchema: { type: "object", properties: { sessionId: sessionIdSchema, runId: { type: "string" }, status: { const: "completed", type: "string" } }, required: ["sessionId", "runId", "status"], additionalProperties: false },
};
const DAY = 86400_000;
function identity(owner, params) {
  const args = params?.arguments;
  if (params?.name !== name || params.delivery?.mode !== "webhook" || typeof args?.sessionId !== "string" || !args.sessionId.trim() || args.sessionId.length > 256 || Object.keys(args).length !== 1) throw fail(-32602, "请指定 agent.completed、单一会话及 webhook 回调");
  const url = callbackUrl(params.delivery.url);
  const sessionId = args.sessionId;
  return { id: `sub_${digest(JSON.stringify([owner, url, name, { sessionId }]))}`, owner, url, sessionId };
}
function createCompletionEvents({ store, receipts, active, readSession, send = post, report = (message, details) => console.info(message, details) }) {
  const operations = new Set();
  const live = lease => active() && store.subscriptions().find(sub => sub.lease === lease && sub.expires > Date.now());
  const prune = () => receipts.prune(() => new Set(store.subscriptions().filter(sub => sub.expires > Date.now()).map(sub => sub.lease)));
  const subscriptionChanges = new Map();
  function cancel(owner, id) {
    for (const op of operations) if ((!owner || op.owner === owner) && (!id || op.id === id)) op.controller.abort();
  }
  async function tracked(sub, work) {
    const op = { owner: sub.owner, id: sub.id, controller: new AbortController() };
    operations.add(op);
    try { return await work(op.controller.signal); } finally { operations.delete(op); }
  }
  async function handle(method, params, owner, authorized, diagnostic = {}) {
    if (method === "events/list") return { events: authorized() ? [definition] : [] };
    const target = identity(owner, params);
    diagnostic.subscriptionId = target.id;
    // 同一订阅的创建、换密钥、取消按请求顺序提交。
    const previous = subscriptionChanges.get(target.id) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => tracked(target, async signal => {
      const check = () => { if (signal.aborted || !active() || !authorized()) throw fail(-32001, "授权已失效"); };
      check();
      if (method === "events/unsubscribe") {
        diagnostic.stage = "persist";
        let removed = false;
        await store.editSubscriptions(owner, rows => {
          const index = rows.findIndex(row => row.id === target.id);
          removed = index >= 0;
          if (removed) rows.splice(index, 1);
        });
        diagnostic.stage = "cleanup";
        diagnostic.removed = removed;
        cancel(owner, target.id);
        await prune();
        report("events/unsubscribe", { subscriptionId: target.id, removed });
        return {};
      }
      const secret = params.delivery.secret;
      signingKey(secret);
      const ttl = params.ttlMs ?? DAY;
      if (!Number.isSafeInteger(ttl) || ttl <= 0) throw fail(-32602, "ttlMs 须为正整数或 null");
      diagnostic.stage = "session";
      await readSession(owner, target.sessionId);
      check();
      const cached = store.subscriptions().find(row => row.owner === owner && row.url === target.url && row.secret === secret && row.verifiedUntil > Date.now() && row.expires > Date.now());
      if (!cached) {
        diagnostic.stage = "callback";
        await verify({ ...target, secret }, signal, send, diagnostic);
      }
      check();
      const expires = Date.now() + Math.min(DAY, ttl);
      diagnostic.stage = "persist";
      await store.editSubscriptions(owner, rows => {
        check();
        const row = rows.find(item => item.id === target.id) ?? { ...target, lease: randomUUID() };
        if (!row.secret) rows.push(row);
        else if (row.secret !== secret) Object.assign(row, { previousSecret: row.secret, previousUntil: Date.now() + 300000 });
        Object.assign(row, { secret, expires, verifiedUntil: cached?.verifiedUntil ?? Date.now() + 300000 });
      });
      report("events/subscribe", { subscriptionId: target.id });
      return { id: target.id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: params.cursor != null };
    }));
    subscriptionChanges.set(target.id, pending);
    try { return await pending; } finally { if (subscriptionChanges.get(target.id) === pending) subscriptionChanges.delete(target.id); }
  }
  async function deliver(sub, event) {
    if (!await receipts.claim(sub.lease, event.eventId)) return;
    await tracked(sub, async signal => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await delay(1000 * 2 ** (attempt - 1), undefined, { signal });
        if (!live(sub.lease) || signal.aborted) return;
        await readSession(sub.owner, sub.sessionId);
        const current = live(sub.lease);
        if (!current || signal.aborted) return;
        let status;
        try {
          const untilExpiry = AbortSignal.timeout(Math.max(1, current.expires - Date.now()));
          ({ status } = await send(current, event, event.eventId, AbortSignal.any([signal, untilExpiry])));
        }
        catch (error) {
          if (signal.aborted || error.data?.reason === "invalid_address") return;
        }
        report("MCP Events 投递", { subscriptionId: sub.id, eventId: event.eventId, attempt: attempt + 1, status: status ?? "network_error" });
        if (status && status !== 408 && status !== 429 && status < 500) return;
      }
    });
  }
  async function turnEnded({ reason, sessionId, turnId }) {
    if (!active() || reason !== "completed" || !sessionId || !turnId) return;
    const targets = store.subscriptions().filter(sub => sub.sessionId === sessionId && sub.expires > Date.now());
    const event = { eventId: `evt_${digest(JSON.stringify([name, sessionId, turnId]))}`, name, timestamp: new Date().toISOString(), data: { sessionId, runId: turnId, status: "completed" }, cursor: null };
    await Promise.all(targets.map(sub => deliver(sub, event).catch(() => report("MCP Events 投递已停止", { subscriptionId: sub.id, eventId: event.eventId }))));
  }
  return { handle, turnEnded, cancel, prune };
}
module.exports = { createCompletionEvents };
