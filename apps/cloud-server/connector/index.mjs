import { createRequire } from 'node:module';
import { connectorQueueKey } from '../../desktop/electron/main/runtime/user-message-provenance.ts';
import { createControl } from './control.mjs';

const requireV2 = createRequire(new URL('../../../plugins/lan-remote-control/package.json', import.meta.url));
const { WebSocketServer, WebSocket } = requireV2('ws');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

// 与 V2 对齐：运行使用持久化轮次 ID，排队项保留逻辑 ID；历史记录可能已不在内存中。
async function snapshot(agentHost, sessionId) {
  const raw = await agentHost.snapshotForDesktop(sessionId);
  function runtimeId(id) {
    try { return agentHost.runtimeTurnId(sessionId, id); }
    catch (error) { if (error.code === 'NOT_FOUND') return id; throw error; }
  }
  const result = { ...raw, queuedTurns: raw.queuedTurns.map(turn => ({ ...turn, queueItemId: connectorQueueKey(turn.id) })) };
  if (raw.activeTurn) {
    const id = runtimeId(raw.activeTurn.id);
    if (id !== raw.activeTurn.id) result.activeTurn = { ...raw.activeTurn, id, queueItemId: connectorQueueKey(raw.activeTurn.id) };
  }
  for (const field of ['items', 'activeItems', 'pendingInputs', 'pendingApprovals']) {
    result[field] = raw[field].map(item => ({ ...item, turnId: runtimeId(item.turnId) }));
  }
  return result;
}

export function createConnector({ host, agent, secret, root, dataDir, invoke }) {
  const { runtime, agentHost } = agent;
  const control = createControl({ host, agent, root, dataDir, invoke });
  const server = new WebSocketServer({ noServer: true, clientTracking: false });
  const sessions = new Map();
  let peer, stopped = false;

  function send(frame) {
    if (peer?.readyState === WebSocket.OPEN) peer.send(JSON.stringify(frame));
  }
  function publish(kind, payload) {
    const { sessionId, turnId } = payload;
    const session = sessions.get(sessionId);
    if (!session) return;
    if (turnId && session.runId === turnId) payload = { ...payload, queueItemId: session.queueItemId };
    send({ event: { kind, sessionId, subscriptionId: session.subscriptionId, at: new Date().toISOString(), payload } });
  }
  const detachEvent = runtime.onEvent(event => publish('agent.event', event));
  const detachEnded = runtime.onTurnEnded(ended => {
    send({ ended }); // 管理端的完成回调独立于实时订阅，网页与定时任务也可触发。
    publish('agent.turnEnded', ended);
  });

  function remove(sessionId) {
    agentHost.hub.unsubscribe(sessions.get(sessionId).subscriptionId);
    sessions.delete(sessionId);
  }
  function disconnect() {
    for (const sessionId of sessions.keys()) remove(sessionId);
    peer?.terminate();
    peer = undefined;
  }
  async function subscribe(sessionId) {
    const current = sessions.get(sessionId);
    if (!current && sessions.size >= 16) fail('LIMIT_EXCEEDED', '会话订阅数量已达上限');
    // 先订阅再读快照，避免漏掉启动事件。仅观察本地事件，不创建会改变审批时限的远程租约。
    const session = current ?? agentHost.hub.subscribe({ scope: 'session', sessionId }, {
      deliver({ sequence, kind, turnId }) {
        if (sequence !== undefined) agentHost.hub.ack(session.subscriptionId, sequence);
        if (!kind.startsWith('turn.') || kind === 'turn.activity') return;
        if (turnId && kind === 'turn.started') {
          const runId = agentHost.runtimeTurnId(sessionId, turnId);
          if (runId !== turnId) Object.assign(session, { runId, queueItemId: connectorQueueKey(turnId) });
        }
        const entries = agentHost.queuedTurns(sessionId).map(({ id, queuePosition }) => ({ id, position: queuePosition }));
        if (entries.length || session.hadQueue) publish('agent.queueChanged', { sessionId, entries });
        session.hadQueue = entries.length > 0;
      },
      close: disconnect,
    });
    sessions.set(sessionId, session);
    try {
      const value = await snapshot(agentHost, sessionId);
      if (sessions.get(sessionId) !== session) fail('NOT_FOUND', '订阅已关闭');
      session.hadQueue ??= value.queuedTurns.length > 0;
      if (value.activeTurn?.queueItemId) Object.assign(session, { runId: value.activeTurn.id, queueItemId: value.activeTurn.queueItemId });
      return { subscriptionId: session.subscriptionId, sessionId, snapshot: value };
    } catch (error) {
      if (!current && sessions.get(sessionId) === session) remove(sessionId);
      throw error;
    }
  }
  function execute(method, input) {
    switch (method) {
      case 'invoke': return control.call(input);
      case 'getSessionSnapshot':
      case 'subscribe': {
        const id = typeof input?.sessionId === 'string' && input.sessionId.trim();
        if (!id || id.length > 512) fail('INVALID_ARGUMENT', '缺少有效会话 ID');
        return method === 'subscribe' ? subscribe(id) : snapshot(agentHost, id);
      }
      case 'unsubscribe':
        for (const [id, session] of sessions) if (session.subscriptionId === input) remove(id);
        return;
      default: fail('NOT_FOUND', '未知执行操作');
    }
  }
  function attach(ws) {
    disconnect();
    peer = ws;
    ws.on('error', () => ws.terminate());
    ws.once('close', () => { if (peer === ws) disconnect(); });
    ws.on('message', async raw => {
      if (peer !== ws) return;
      let id;
      try {
        const request = JSON.parse(raw.toString());
        id = request.id;
        const value = await execute(request.method, request.input);
        if (peer === ws) send({ id, value });
      } catch (error) {
        const code = error.data?.errorCode ?? error.errorCode ?? error.code ?? 'INTERNAL';
        if (peer === ws) send({ id, error: { code: String(code), message: error.message } });
      }
    });
  }
  return {
    upgrade(req, socket, head) {
      if (stopped || req.headers.origin || req.headers.authorization !== `Bearer ${secret}`) {
        return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      }
      server.handleUpgrade(req, socket, head, attach);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      disconnect();
      detachEvent();
      detachEnded();
      control.stop();
      server.close();
    },
  };
}
