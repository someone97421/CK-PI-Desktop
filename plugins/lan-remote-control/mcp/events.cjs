const { randomUUID, createHash } = require("node:crypto");
const { publicText, publicInput, publicApproval, publicSnapshot } = require("./public-data.cjs");

const MAX_SUBSCRIPTIONS = 16; // 与宿主的 MAX_DESKTOP_SUBSCRIPTIONS_PER_PLUGIN 一致。
const MAX_RUNS = 128;
const MAX_EVENTS = 256;
const MAX_EVENT_BYTES = 1024 * 1024;
const MAX_EARLY_FRAMES = MAX_EVENTS;
const terminalType = { completed: "completed", error: "failed", aborted: "cancelled" };
const taskTools = new Set(["Task", "TaskResume"]);

function createRunEvents({ desktop, onEvent }) {
  const restartEpoch = randomUUID();
  const sessions = new Map();
  const runs = new Map();
  const opening = new Map();
  const retained = new Map();
  let openQueue = Promise.resolve();
  let generation = 0;
  let closed = false;

  function runState(sessionId, runId) {
    const key = JSON.stringify([sessionId, runId]);
    let state = runs.get(key);
    if (state) runs.delete(key);
    else {
      if (runs.size >= MAX_RUNS) runs.delete(runs.keys().next().value);
      state = {
        sessionId, runId, epoch: `${restartEpoch}:${++generation}`, seq: 0, bytes: 0,
        events: [], seen: new Set(), text: new Map(), subtasks: new Set(), started: false, terminal: null,
      };
    }
    runs.set(key, state);
    return state;
  }

  const cursor = (state) => ({ epoch: state.epoch, afterSeq: state.seq });

  function emit(state, at, payload) {
    const frame = { sessionId: state.sessionId, runId: state.runId, ...(state.queueItemId && { queueItemId: state.queueItemId }), seq: ++state.seq, epoch: state.epoch, at, ...payload };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    state.events.push({ frame, bytes });
    state.bytes += bytes;
    while (state.events.length > MAX_EVENTS || state.bytes > MAX_EVENT_BYTES) {
      state.bytes -= state.events.shift().bytes;
    }
    onEvent(frame);
  }

  function resetSessionRuns(sessionId, reason) {
    for (const state of runs.values()) {
      if (state.sessionId !== sessionId || state.terminal || (reason === "subscription_reopened" && !state.polled)) continue;
      const previousEpoch = state.epoch;
      const previousSeq = state.seq;
      Object.assign(state, { epoch: `${restartEpoch}:${++generation}`, seq: 0, bytes: 0, started: false, polled: false, gapReason: reason });
      state.events.length = 0;
      state.seen.clear();
      state.text.clear();
      state.subtasks.clear();
      if (reason === "subscription_evicted") {
        onEvent({ sessionId, runId: state.runId, epoch: previousEpoch, seq: previousSeq + 1,
          at: new Date().toISOString(), type: "gap", gap: true, reason });
      }
    }
  }

  function retain(sessionId) {
    retained.set(sessionId, (retained.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = retained.get(sessionId);
      if (count > 1) retained.set(sessionId, count - 1);
      else retained.delete(sessionId);
    };
  }

  function textEvent(state, event) {
    const message = event.message;
    if (message.role !== "assistant" || message.modelSystem) return;
    const previous = state.text.get(message.id);
    const append = event.type === "message_update" && (event.stream === "delta" || event.deltaText !== undefined || event.resetText);
    if (append && !event.deltaText && !event.resetText) return;
    if (append && !event.resetText && !previous?.knownStart) {
      // A fragment without its prefix may be in the middle of a credential.
      state.text.set(message.id, { knownStart: false });
      return;
    }
    const content = append
      ? (event.resetText ? "" : previous.raw) + (event.deltaText ?? "")
      : message.content;
    const text = publicText(content);
    const before = previous?.public ?? "";
    if (event.type === "message_end") state.text.delete(message.id);
    else state.text.set(message.id, { raw: content, public: text, knownStart: true });
    const reset = event.resetText === true || previous?.knownStart === false || !text.startsWith(before);
    if (!reset && text === before) return;
    return { type: "text", messageId: message.id, text: reset ? text : text.slice(before.length),
      ...(reset ? { reset: true } : { offset: before.length }) };
  }

  function projectAgentEvent(state, envelope) {
    const { event, parentToolCallId } = envelope;
    switch (event.type) {
      case "agent_start":
      case "turn_start":
        if (parentToolCallId || state.started) return;
        state.started = true;
        return { type: "start" };
      case "message_start":
      case "message_update":
      case "message_end":
        return textEvent(state, event);
      case "tool_start":
        if (taskTools.has(event.toolName)) state.subtasks.add(event.toolCallId);
        return { type: state.subtasks.has(event.toolCallId) ? "subtask" : "tool", phase: "started",
          toolCallId: event.toolCallId, toolName: event.toolName };
      case "tool_update":
        return { type: state.subtasks.has(event.toolCallId) ? "subtask" : "tool", phase: "updated", toolCallId: event.toolCallId };
      case "tool_end": {
        const subtask = state.subtasks.delete(event.toolCallId);
        return { type: subtask ? "subtask" : "tool", phase: event.isError ? "failed" : "completed", toolCallId: event.toolCallId };
      }
      case "asktool_request":
        return { type: "input", phase: "requested", input: publicInput(event.request) };
      case "tool_permission_request":
        return { type: "approval", phase: "requested", approval: publicApproval(event.request) };
    }
  }

  function dispatch(session, { sessionId, kind, payload, at }) {
    if (payload?.sessionId !== sessionId) return;
    if (kind === "agent.queueChanged") {
      const next = new Map(payload.entries.map(({ id, position }) => [id, position]));
      const previous = session.queue;
      session.queue = next;
      for (const [runId, position] of next) {
        if (previous.get(runId) !== position) emit(runState(sessionId, runId), at, { type: "queue", phase: "queued", position });
      }
      for (const runId of previous.keys()) {
        if (!next.has(runId)) emit(runState(sessionId, runId), at, { type: "queue", phase: "removed" });
      }
      return;
    }
    if (!payload.turnId) return;
    const state = runState(sessionId, payload.turnId);
    if (payload.queueItemId && !state.queueItemId) {
      state.queueItemId = payload.queueItemId;
      const queued = runs.get(JSON.stringify([sessionId, payload.queueItemId.replace(/^queue:/, "")]));
      if (queued && queued !== state) for (const { frame } of queued.events) {
        if (frame.type === "queue") emit(state, frame.at, { type: "queue", phase: frame.phase, ...(frame.position !== undefined && { position: frame.position }) });
      }
    }
    if (state.terminal) return;
    if (kind === "agent.turnEnded") {
      const type = terminalType[payload.reason];
      if (!type) return;
      state.terminal = type;
      state.text.clear();
      state.subtasks.clear();
      emit(state, at, { type });
      return;
    }
    if (kind !== "agent.event") return;
    const { event, ts, parentToolCallId, agentName } = payload;
    const rawFingerprint = JSON.stringify([ts, parentToolCallId, payload.hostRevision, event]);
    const fingerprint = rawFingerprint.length > 256 ? createHash("sha256").update(rawFingerprint).digest("base64url") : rawFingerprint;
    if (state.seen.has(fingerprint)) return;
    state.seen.add(fingerprint);
    if (state.seen.size > MAX_EVENTS) state.seen.delete(state.seen.values().next().value);
    const projected = projectAgentEvent(state, payload);
    if (projected) emit(state, at, { ...projected,
      ...(parentToolCallId && { parentToolCallId }), ...(agentName && { agentName }) });
  }

  function onDesktopEvent(frame) {
    if (closed || !["agent.event", "agent.turnEnded", "agent.queueChanged"].includes(frame.kind)) return;
    const session = sessions.get(frame.sessionId);
    if (!session) return;
    if (session.subscriptionId === undefined) {
      session.early.push(frame);
      if (session.early.length > MAX_EARLY_FRAMES) session.early.shift();
    } else if (session.subscriptionId === frame.subscriptionId) dispatch(session, frame);
  }

  async function openSubscription(sessionId) {
    if (closed) throw new Error("运行事件流已关闭。");
    if (sessions.size >= MAX_SUBSCRIPTIONS) {
      const oldest = sessions.keys().next().value;
      const evictedId = [...sessions.keys()].find((id) => !retained.has(id)) ?? oldest;
      await desktop.unsubscribe(sessions.get(evictedId).subscriptionId);
      sessions.delete(evictedId);
      resetSessionRuns(evictedId, "subscription_evicted");
      if (closed) throw new Error("运行事件流已关闭。");
    }
    const session = { early: [], queue: new Map() };
    sessions.set(sessionId, session);
    try {
      const { subscriptionId, snapshot: raw } = await desktop.subscribe({ sessionId });
      session.subscriptionId = subscriptionId;
      if (closed) throw new Error("运行事件流已关闭。");
      resetSessionRuns(sessionId, "subscription_reopened");
      const early = session.early.filter((frame) => frame.subscriptionId === subscriptionId);
      session.early = [];
      if (raw) {
        if (!early.some((frame) => frame.kind === "agent.queueChanged")) {
          session.queue = new Map(raw.queuedTurns.map(({ id, queuePosition }) => [id, queuePosition]));
        }
        for (const item of raw.activeItems) {
          const state = runState(sessionId, item.turnId);
          if (item.itemType === "tool" && taskTools.has(item.content.toolName)) state.subtasks.add(item.id);
          if (item.itemType !== "message" || item.content.role !== "assistant") continue;
          if (early.some((frame) => frame.kind === "agent.event" && frame.payload.event.message?.id === item.id)) continue;
          state.text.set(item.id, { raw: item.content.content, public: publicText(item.content.content), knownStart: true });
        }
      }
      for (const frame of early) dispatch(session, frame);
      if (raw) {
        for (const item of raw.activeItems) {
          if (item.itemType !== "message" || item.content.role !== "assistant") continue;
          const state = runState(sessionId, item.turnId);
          if (!state.terminal && state.text.get(item.id)?.knownStart === false) {
            state.text.set(item.id, { raw: item.content.content, public: publicText(item.content.content), knownStart: true });
          }
        }
      }
      return raw;
    } catch (error) {
      if (session.subscriptionId === undefined) sessions.delete(sessionId);
      else if (!closed) {
        await desktop.unsubscribe(session.subscriptionId);
        sessions.delete(sessionId);
      }
      throw error;
    }
  }

  function ensureSubscribed(sessionId) {
    if (closed) throw new Error("运行事件流已关闭。");
    const pending = opening.get(sessionId);
    if (pending) return pending;
    const existing = sessions.get(sessionId);
    if (existing) {
      sessions.delete(sessionId);
      sessions.set(sessionId, existing);
      return null;
    }
    const next = openQueue.then(() => openSubscription(sessionId)).finally(() => opening.delete(sessionId));
    opening.set(sessionId, next);
    openQueue = next.then(() => {}, () => {});
    return next;
  }

  async function ensure(sessionId) {
    return (await ensureSubscribed(sessionId)) ?? desktop.getSessionSnapshot({ sessionId });
  }

  async function captureSnapshot({ sessionId, runId }, read) {
    const state = runState(sessionId, runId);
    // Events arriving after this point stay available to replay. If subscribing
    // changed the epoch, replay starts at the beginning of the new epoch.
    const position = cursor(state);
    const raw = await read(sessionId);
    if (read === ensure && state.epoch !== position.epoch) {
      position.epoch = state.epoch;
      position.afterSeq = 0;
    }
    const projected = publicSnapshot(raw, sessionId, runId);
    if (projected && state.terminal) projected.runStatus = state.terminal;
    return { sessionId, runId, cursor: position, snapshot: projected };
  }

  function snapshot(input) {
    return captureSnapshot(input, ensure);
  }

  async function get({ sessionId, runId, afterSeq, epoch }) {
    if (closed) throw new Error("运行事件流已关闭。");
    const state = runState(sessionId, runId);
    const watching = sessions.get(sessionId)?.subscriptionId !== undefined;
    const from = afterSeq ?? 0;
    const initial = afterSeq === undefined && epoch === undefined;
    const earliest = state.events[0]?.frame.seq ?? state.seq + 1;
    const reason = initial ? undefined : epoch === undefined ? "epoch_required" :
      epoch !== state.epoch ? (state.gapReason ?? "epoch_changed") :
      !watching && !state.terminal ? "subscription_inactive" :
      from > state.seq ? "cursor_ahead" : from < earliest - 1 ? "events_expired" : undefined;
    if (initial || reason) {
      if (!watching && !state.terminal) state.polled = true;
      return {
        ...(await captureSnapshot({ sessionId, runId }, (id) => desktop.getSessionSnapshot({ sessionId: id }))),
        events: [], gap: !!reason, ...(reason && { reason }),
      };
    }
    return { sessionId, runId, cursor: cursor(state), events: state.events.filter(({ frame }) => frame.seq > from).map(({ frame }) => frame), gap: false };
  }

  let closing;
  function close() {
    if (closing) return closing;
    closed = true;
    closing = (async () => {
      await openQueue;
      const held = [...sessions.values()];
      sessions.clear();
      retained.clear();
      runs.clear();
      await Promise.allSettled(held.map(({ subscriptionId }) => desktop.unsubscribe(subscriptionId)));
    })();
    return closing;
  }

  function disconnected() {
    for (const id of sessions.keys()) resetSessionRuns(id, "subscription_evicted");
    sessions.clear();
  }
  return { ensure, get, snapshot, onDesktopEvent, disconnected, close, retain };
}

module.exports = { createRunEvents };
