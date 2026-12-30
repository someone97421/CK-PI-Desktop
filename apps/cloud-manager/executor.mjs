import { createRequire } from 'node:module';
import { host } from './engine.mjs';

const requireV2 = createRequire(new URL('../../plugins/lan-remote-control/package.json', import.meta.url));
const WebSocket = requireV2('ws');

// 一条内部连接复用 V2 的宿主调用与事件。断线只拒绝未完成的请求，不重发。
export function executor(item, receive) {
  let socket, opening, sequence = 0;
  const pending = new Map();
  function connect() {
    if (socket) return opening;
    const ws = socket = new WebSocket(`ws://${host(item)}:7878/_cloud/execute`, {
      headers: { authorization: `Bearer ${item.secret}` }, handshakeTimeout: 10_000,
    });
    opening = new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.on('error', () => ws.terminate());
      ws.once('close', () => {
        reject(new Error('助手未运行或不支持云 MCP，请检查实例状态及镜像版本'));
        if (socket !== ws) return;
        socket = undefined;
        for (const task of pending.values()) task.reject(new Error('助手连接已中断，请核对执行结果'));
        pending.clear();
        receive({ disconnected: true });
      });
    });
    ws.on('message', raw => {
      if (socket !== ws) return;
      try {
        const frame = JSON.parse(raw.toString());
        if (!frame.id) return receive(frame);
        const task = pending.get(frame.id);
        if (!task) return;
        pending.delete(frame.id);
        if (frame.error) task.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
        else task.resolve(frame.value);
      } catch { ws.terminate(); }
    });
    return opening;
  }
  function call(method, input) {
    if (socket?.readyState !== WebSocket.OPEN) throw new Error('助手未连接');
    const id = ++sequence;
    const message = JSON.stringify({ id, method, input });
    const timer = setTimeout(() => pending.get(id)?.reject(new Error('实例响应超时，请核对执行结果')), 120_000);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(message);
    }).finally(() => { clearTimeout(timer); pending.delete(id); });
  }
  return {
    connect, close: () => socket?.terminate(),
    invoke: ({ args }) => call('invoke', args),
    subscribe: input => call('subscribe', input),
    getSessionSnapshot: input => call('getSessionSnapshot', input),
    unsubscribe: async id => { if (socket?.readyState === WebSocket.OPEN) await call('unsubscribe', id); },
  };
}
