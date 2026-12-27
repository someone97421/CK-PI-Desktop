"use strict";

const { randomUUID } = require("node:crypto");
const { HOST_CHANNEL } = require("./plugin-views.cjs");

// 客户端序号只在自己的 WebSocket 内有效。宿主租约 ID 永远不交给页面。
function createBrowserStreams({ ipcInvoke, activeConnection, sendWs, inFlight, log }) {
  async function invoke(stream, payload) {
    const reply = await ipcInvoke(HOST_CHANNEL, [{ op: "browser", streamId: stream.key, sessionId: stream.sessionId, payload }]);
    if (!reply?.ok) throw new Error(reply?.error?.message || "浏览器投射不可用");
    return reply.data;
  }

  function stop(conn, stream) {
    if (conn.streams.get(stream.id) !== stream) return;
    conn.streams.delete(stream.id);
    // 结束时可能仍在校验工程或创建页面；等启动完成再释放，不等待在途的取帧。
    const task = stream.ready.then(() => invoke(stream, { action: "stop" }), () => {});
    inFlight.add(task);
    void task.catch(error => log(`释放浏览器画面失败: ${error.message}`)).finally(() => inFlight.delete(task));
  }

  function close(conn) {
    for (const stream of conn.streams.values()) stop(conn, stream);
  }

  async function receive(conn, { id, request, sessionId }) {
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff || !request || typeof request.action !== "string") return;
    let stream = conn.streams.get(id);
    const live = () => conn.streams.get(id) === stream && activeConnection(conn);
    const send = value => sendWs(conn, { type: "browser-stream", id, ...value });
    try {
      if (request.action === "start") {
        if (stream) stop(conn, stream);
        if (typeof sessionId !== "string" || !sessionId.trim()) return send({ error: "缺少浏览器会话" });
        stream = { id, key: randomUUID(), sessionId };
        conn.streams.set(id, stream);
        stream.ready = invoke(stream, request);
        stream.controls = stream.ready;
        const { tabId, state } = await stream.ready;
        if (live()) send({ tabId, state, started: true });
        return;
      }
      if (!stream) return;
      if (request.action === "stop") return stop(conn, stream);
      if (request.action === "stopLoading") {
        await stream.ready;
        if (live()) await invoke(stream, request);
        return;
      }
      if (request.action !== "next") {
        // 输入按抵达顺序执行，不能排在两秒的静态页面长轮询后面。
        stream.controls = stream.controls.then(() => live() && invoke(stream, request));
        await stream.controls;
        return;
      }
      if (stream.reading) return;
      stream.reading = true;
      await stream.ready;
      if (!live()) return;
      const { data, width, height, state } = await invoke(stream, { action: "next" });
      stream.reading = false;
      if (!live()) return;
      // 单个二进制包：网络序 JSON 头长度、元数据、JPEG。下一帧由客户端绘制完成后索取。
      if (!data) return send({ state });
      const header = Buffer.from(JSON.stringify({ id, width, height, state }));
      const size = Buffer.allocUnsafe(4);
      size.writeUInt32BE(header.length);
      conn.ws.send(Buffer.concat([size, header, Buffer.from(data, "base64")]));
    } catch (error) {
      if (live()) send({ error: String(error?.message ?? error) });
      if (stream) stop(conn, stream);
    }
  }
  return { receive, close };
}

module.exports = { createBrowserStreams };
