import { createHash } from "node:crypto";
import { WebSocket, getGlobalDispatcher } from "undici";
import { normalizeContext, type Api, type AssistantMessage, type FetchFunction, type Model } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { DEFAULT_RESPONSES_WS_IDLE_MINUTES, type MessageUsage, type ModelBinding } from "@pi-desktop/shared";
import { convertToLlm } from "./pi-runtime-messages.js";

type Transfer = NonNullable<NonNullable<MessageUsage["modelCall"]>["responsesTransfer"]>;
type Continuation = { id: string; settings: string; prefix: string[] };
type Connection = {
  socket: WebSocket;
  key: string;
  dispatcher: ReturnType<typeof getGlobalDispatcher>;
  continuation?: Continuation;
  idle?: NodeJS.Timeout;
};

const toolProviders = new Set(["openai", "openai-codex", "opencode"]);
const encoder = new TextEncoder();
// 不在空闲连接中保留整份媒体、历史消息或鉴权头。
function fingerprint(item: unknown, json = JSON.stringify(item)) {
  // 无上游 ID 时 pi-ai 会用消息下标生成 msg_pi_N；单独投影助手回复与整段历史的下标不同。
  if (item && typeof item === "object" && "role" in item && item.role === "assistant" &&
    "id" in item && typeof item.id === "string" && /^msg_pi_\d+(_\d+)?$/.test(item.id)) {
    json = JSON.stringify({ ...item, id: item.id.replace(/^msg_pi_\d+/, "msg_pi_0") });
  }
  return createHash("sha256").update(json).digest("base64");
}

function connect(socket: WebSocket, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      socket.onopen = socket.onerror = socket.onclose = null;
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(signal.reason);
    const timeout = setTimeout(() => finish(new Error("Responses WebSocket 握手超时")), 10_000);
    socket.onopen = () => finish();
    socket.onerror = socket.onclose = () => finish(new Error("Responses WebSocket 握手失败，请检查中转的 WebSocket 支持"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** 每个主会话单独持有连接。只替换最终的网络传输，保留 SDK 的请求组装和 Responses 事件解析。 */
export class ResponsesWebSocket {
  private connection?: Connection;
  private pending?: { connection: Connection; settings: string; prefix: string[] };
  private transfer?: Transfer;
  private signal?: AbortSignal;
  // 已发出但未收到确定拒绝：包括断线、解析失败和外层空闲超时，不能交给通用重试再次计费。
  sent = false;

  get sentBytes() { return this.transfer?.sentBytes; }

  private keepAlive(connection: Connection, minutes = DEFAULT_RESPONSES_WS_IDLE_MINUTES) {
    const expire = () => { if (this.connection === connection) this.close(); };
    connection.socket.onclose = expire;
    connection.idle = minutes === 0 ? undefined : setTimeout(expire, minutes * 60_000).unref();
  }

  close() {
    const connection = this.connection;
    this.connection = undefined;
    this.pending = undefined;
    if (connection) {
      clearTimeout(connection.idle);
      connection.socket.onclose = null;
      connection.socket.close();
    }
  }

  begin(signal: AbortSignal) {
    this.signal = signal;
    this.transfer = undefined;
    this.sent = false;
    this.pending = undefined;
  }

  finish(model: Model<Api>, message: AssistantMessage, signal: AbortSignal): Transfer | undefined {
    if (this.signal !== signal) return;
    this.signal = undefined;
    const pending = this.pending;
    this.pending = undefined;
    if (pending && pending.connection === this.connection) {
      const { connection, settings, prefix } = pending;
      if (!signal.aborted && message.responseId && (message.stopReason === "stop" || message.stopReason === "toolUse")) {
        // 用与下一轮完全相同的 pi-ai 投影（包含工具参数规范化、推理签名），而非直接比较上游 output。
        const items = convertResponsesMessages(model, normalizeContext({ messages: convertToLlm([message]) }), toolProviders)
          .filter(item => item.type !== "function_call_output" && item.type !== "custom_tool_call_output");
        if (items.length) connection.continuation = { id: message.responseId, settings,
          prefix: prefix.concat(items.map(item => fingerprint(item))) };
      } else {
        this.close();
      }
    }
    return this.transfer;
  }

  transport(model: Model<Api>, providerId: string, config: Pick<ModelBinding, "responsesTransport" | "responsesWsIdleMinutes"> | undefined, http: FetchFunction = globalThis.fetch): FetchFunction {
    const mode = config?.responsesTransport;
    if (model.api !== "openai-responses" || (mode !== "auto" && mode !== "websocket")) {
      this.close();
      return http;
    }
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (init?.method?.toUpperCase() !== "POST" || !/\/responses\/?$/.test(url.pathname) || typeof init.body !== "string") {
        if (mode === "websocket") throw new Error("当前请求无法使用 Responses WebSocket");
        return http(input, init);
      }
      const signal = AbortSignal.any([...(this.signal ? [this.signal] : []), ...(init.signal ? [init.signal] : [])]);
      signal.throwIfAborted();
      if (url.protocol === "https:") url.protocol = "wss:";
      else if (url.protocol === "http:") url.protocol = "ws:";
      const headers = new Headers(init.headers);
      for (const name of ["content-length", "content-type", "accept", "connection", "upgrade", "host"]) headers.delete(name);
      if (!headers.has("openai-beta")) headers.set("openai-beta", "responses_websockets=2026-02-06");
      const key = fingerprint([providerId, model.id, url.href, [...headers]]);
      const dispatcher = getGlobalDispatcher();
      const transfer = this.transfer = { fullBytes: 0, sentBytes: 0, full: 0, incremental: 0, reused: 0, fallback: 0 };
      if (this.connection?.key !== key || this.connection.dispatcher !== dispatcher || this.connection.socket.readyState !== WebSocket.OPEN) this.close();
      const reused = !!this.connection;
      if (!this.connection) {
        let opening: Connection | undefined;
        try {
          const socket = new WebSocket(url, { headers: Object.fromEntries(headers), dispatcher });
          opening = this.connection = { socket, key, dispatcher };
          await connect(socket, signal);
          signal.throwIfAborted();
        } catch (error) {
          if (this.connection !== opening) throw error;
          this.close();
          signal.throwIfAborted();
          if (mode !== "auto") throw error;
          transfer.fallback++;
          transfer.fullBytes = transfer.sentBytes = Buffer.byteLength(init.body);
          return http(input, init);
        }
      }
      const connection = this.connection;
      clearTimeout(connection.idle);
      const { stream, stream_options, background, ...body }: Record<string, unknown> = JSON.parse(init.body);
      const { input: items, max_output_tokens, ...settings } = body;
      const chainInput = Array.isArray(items) && !body.previous_response_id && !body.conversation ? items : undefined;
      let itemBytes = 0;
      const prefix = chainInput?.map(item => {
        const json = JSON.stringify(item);
        itemBytes += Buffer.byteLength(json);
        return fingerprint(item, json);
      }) ?? [];
      const signature = fingerprint(settings);
      const last = connection.continuation;
      connection.continuation = undefined;
      const delta = chainInput && last && last.settings === signature && prefix.length > last.prefix.length &&
        last.prefix.every((value, index) => value === prefix[index]) ? last : undefined;
      const full = () => JSON.stringify({ ...body, type: "response.create" });
      const payload = delta && chainInput ? JSON.stringify({ ...body, type: "response.create", previous_response_id: delta.id,
        input: chainInput.slice(delta.prefix.length) }) : full();
      // 已有逐项序列化结果，避免只为统计再拼一遍含全部 Base64 的巨型字符串。
      transfer.fullBytes = delta
        ? Buffer.byteLength(JSON.stringify({ ...body, type: "response.create", input: [] })) + itemBytes + prefix.length - 1
        : Buffer.byteLength(payload);
      if (chainInput) this.pending = { connection, settings: signature, prefix };
      const socket = connection.socket;
      const send = (data: string, incremental: boolean) => {
        signal.throwIfAborted();
        if (socket.readyState !== WebSocket.OPEN) throw new Error("Responses WebSocket 已关闭");
        socket.send(data);
        this.sent = true;
        transfer.sentBytes += Buffer.byteLength(data);
        if (incremental) transfer.incremental++;
        else transfer.full++;
        if (reused) transfer.reused++;
      };
      // 适配回 SDK 自己的流解析器；这里只封装事件边界，不重写工具调用、用量和推理事件。
      let cancel: () => void;
      // 首事件可能是网关拒绝，延后交给 SDK，避免把 429 等错误伪装成成功的 SSE 响应。
      let ready!: (rejection?: Response) => void;
      const firstEvent = new Promise<Response | undefined>(resolve => { ready = resolve; });
      const streamBody = new ReadableStream<Uint8Array>({
        start: controller => {
          let received = false;
          const detach = () => {
            socket.onmessage = socket.onerror = socket.onclose = null;
            signal.removeEventListener("abort", abort);
          };
          cancel = () => { detach(); if (this.connection === connection) this.close(); };
          const fail = (error: unknown) => { cancel(); controller.error(error); ready(); };
          const abort = () => fail(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          socket.onerror = socket.onclose = () => fail(new Error("Responses WebSocket 中断，未确认请求结果，未自动重发"));
          socket.onmessage = ({ data }) => {
            try {
              const event = JSON.parse(data);
              const error = event.type === "error" ? event.error ?? event : event.response?.error;
              if (!received && delta && !transfer.full && error?.code === "previous_response_not_found") {
                // 仅在上游明确拒绝续接、尚未开始生成时恢复一次完整请求。
                this.sent = false;
                send(full(), false);
                return;
              }
              if (event.type === "error") {
                const status = event.status ?? error.status;
                if (!received && Number.isInteger(status) && status >= 400 && status < 600) {
                  const rejection = Response.json({ error }, { status, headers: event.headers });
                  this.sent = false;
                  cancel();
                  controller.close();
                  ready(rejection);
                  return;
                }
                event.code = error.code ?? error.type;
                event.message = error.message ?? "Responses WebSocket error";
              }
              received = true;
              ready();
              if (event.type === "response.done") event.type = `response.${event.response?.status ?? "completed"}`;
              if (event.type === "response.cancelled") {
                event.type = "response.incomplete";
                event.response = { ...event.response, status: "incomplete", incomplete_details: { reason: "cancelled" } };
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
              if (["response.completed", "response.incomplete", "response.failed", "error"].includes(event.type)) {
                detach();
                controller.close();
                if (event.type !== "response.completed") this.close();
                else this.keepAlive(connection, config?.responsesWsIdleMinutes);
              }
            } catch (error) { fail(error); }
          };
          try { send(payload, !!delta); } catch (error) { fail(error); }
        },
        cancel: () => cancel(),
      });
      return await firstEvent ?? new Response(streamBody, { headers: { "content-type": "text/event-stream" } });
    };
  }
}
