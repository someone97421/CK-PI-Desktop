import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

const EMPTY_STATE = Object.freeze({
  status: "idle",
  turnId: null,
  anchorMessageId: null,
  suggestions: Object.freeze([]),
  updatedAt: 0,
});

const CALL_GAP_MS = 180;
const GENERATING_POLL_MS = 450;
const MAX_GENERATING_POLLS = 120;
const INITIAL_RETRY_DELAYS_MS = [300, 500, 800, 1200];

const STYLES = `
.nr-anchor {
  display: block;
  width: 100%;
  min-width: 0;
}
.nr-list {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding-top: 4px;
}
.nr-bubble {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--ds-border-default, rgba(128, 128, 128, 0.28));
  background: var(--ds-bg-subtle, rgba(128, 128, 128, 0.08));
  color: var(--ds-text-primary, inherit);
  font: inherit;
  font-size: 13px;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, transform 120ms ease;
  box-sizing: border-box;
}
.nr-bubble:hover,
.nr-bubble:focus-visible {
  background: var(--ds-bg-hover, rgba(128, 128, 128, 0.16));
  border-color: var(--ds-accent, rgba(102, 81, 210, 0.65));
  outline: none;
}
.nr-bubble:active {
  transform: translateY(0.5px);
}
.nr-bubble-icon {
  flex: 0 0 auto;
  opacity: 0.65;
  font-size: 12px;
  line-height: 1;
}
.nr-bubble-text {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nr-tooltip {
  position: fixed;
  pointer-events: none;
  max-width: min(520px, calc(100vw - 24px));
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid var(--ds-border-default, rgba(128, 128, 128, 0.35));
  background: var(--ds-bg-elevated, #1f1f23);
  color: var(--ds-text-primary, #f4f4f5);
  box-shadow: var(--ds-shadow-dialog, 0 8px 24px rgba(0, 0, 0, 0.28));
  font: 13px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  white-space: pre-wrap;
  word-break: break-word;
  opacity: 0;
  transition: opacity 90ms ease;
}
.nr-tooltip[data-visible="true"] {
  opacity: 1;
}
`;

let disposePlugin = null;

function createTooltipController(pi) {
  let layer = null;
  let tooltipEl = null;

  function ensureLayer() {
    if (tooltipEl) return tooltipEl;
    if (typeof pi.ui?.openLayer !== "function") return null;
    layer = pi.ui.openLayer();
    tooltipEl = document.createElement("div");
    tooltipEl.className = "nr-tooltip";
    tooltipEl.setAttribute("role", "tooltip");
    layer.element.appendChild(tooltipEl);
    return tooltipEl;
  }

  function show(target, text) {
    if (!target || !text) return;
    const el = ensureLayer();
    if (!el) return;
    el.textContent = text;
    el.dataset.visible = "false";
    el.style.left = "0px";
    el.style.top = "0px";

    const rect = target.getBoundingClientRect();
    const tipRect = el.getBoundingClientRect();
    const margin = 12;
    const gap = 8;

    let left = rect.left;
    if (left + tipRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - margin - tipRect.width);
    }
    if (left < margin) left = margin;

    let top = rect.top - tipRect.height - gap;
    if (top < margin) {
      top = Math.min(window.innerHeight - margin - tipRect.height, rect.bottom + gap);
    }
    if (top < margin) top = margin;

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.dataset.visible = "true";
  }

  function hide() {
    if (!tooltipEl) return;
    tooltipEl.dataset.visible = "false";
  }

  function dispose() {
    tooltipEl = null;
    if (layer) {
      layer.close();
      layer = null;
    }
  }

  return { show, hide, dispose };
}

function createSuggestionStore(pi) {
  const states = new Map();
  const listeners = new Set();
  const timers = new Map();
  const inFlight = new Set();
  const lastCallBySession = new Map();
  let stopped = false;

  function emit() {
    for (const listener of listeners) listener();
  }

  function get(sessionId) {
    if (!sessionId) return EMPTY_STATE;
    return states.get(sessionId) ?? EMPTY_STATE;
  }

  function clearTimer(sessionId) {
    const timer = timers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      timers.delete(sessionId);
    }
  }

  function matchesTarget(state, messageId, taskMessageIds) {
    if (!state?.anchorMessageId) return false;
    if (state.anchorMessageId === messageId) return true;
    return Array.isArray(taskMessageIds) && taskMessageIds.includes(state.anchorMessageId);
  }

  function sameState(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (
      a.status !== b.status ||
      a.turnId !== b.turnId ||
      a.anchorMessageId !== b.anchorMessageId ||
      a.updatedAt !== b.updatedAt ||
      a.suggestions.length !== b.suggestions.length
    ) {
      return false;
    }
    for (let i = 0; i < a.suggestions.length; i += 1) {
      if (a.suggestions[i] !== b.suggestions[i]) return false;
    }
    return true;
  }

  function set(sessionId, next) {
    const prev = states.get(sessionId);
    if (sameState(prev, next)) return;
    states.set(sessionId, next);
    emit();
  }

  function clearLocal(sessionId) {
    if (!sessionId) return;
    clearTimer(sessionId);
    set(sessionId, EMPTY_STATE);
  }

  async function poll(sessionId, messageId, taskMessageIds, attempt = 0, generatingCount = 0) {
    if (stopped || !sessionId || inFlight.has(sessionId)) return;
    clearTimer(sessionId);

    const lastAt = lastCallBySession.get(sessionId) ?? 0;
    const wait = Math.max(0, CALL_GAP_MS - (Date.now() - lastAt));
    if (wait > 0) {
      timers.set(
        sessionId,
        setTimeout(() => {
          void poll(sessionId, messageId, taskMessageIds, attempt, generatingCount);
        }, wait),
      );
      return;
    }

    inFlight.add(sessionId);
    lastCallBySession.set(sessionId, Date.now());
    try {
      const response = await pi.dispatch("plugin.call", {
        method: "suggestions.get",
        args: { sessionId },
      });
      if (stopped) return;

      const next = {
        status: response?.status === "generating" || response?.status === "ready" ? response.status : "idle",
        turnId: typeof response?.turnId === "string" ? response.turnId : null,
        anchorMessageId: typeof response?.anchorMessageId === "string" ? response.anchorMessageId : null,
        suggestions: Array.isArray(response?.suggestions)
          ? response.suggestions.filter((item) => typeof item === "string" && item.trim())
          : [],
        updatedAt: typeof response?.updatedAt === "number" ? response.updatedAt : 0,
      };
      set(sessionId, next);

      if (next.status === "generating" && generatingCount < MAX_GENERATING_POLLS) {
        timers.set(
          sessionId,
          setTimeout(() => {
            void poll(sessionId, messageId, taskMessageIds, attempt, generatingCount + 1);
          }, GENERATING_POLL_MS),
        );
        return;
      }

      // A newly settled message may render slightly before `session:turnEnded` reaches main.
      const matchedReady = next.status === "ready" && matchesTarget(next, messageId, taskMessageIds);
      if (!matchedReady && attempt < INITIAL_RETRY_DELAYS_MS.length) {
        const delay = INITIAL_RETRY_DELAYS_MS[attempt];
        timers.set(
          sessionId,
          setTimeout(() => {
            void poll(sessionId, messageId, taskMessageIds, attempt + 1, generatingCount);
          }, delay),
        );
      }
    } catch {
      // Never surface background polling failures in the transcript UI.
    } finally {
      inFlight.delete(sessionId);
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function stop() {
    stopped = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    listeners.clear();
    states.clear();
  }

  return {
    get,
    poll,
    clearLocal,
    clearTimer,
    matchesTarget,
    subscribe,
    stop,
  };
}

function hasFollowingMessageRow(node) {
  const row = node?.closest?.(".message-row");
  if (!row) return false;
  let sibling = row.nextElementSibling;
  while (sibling) {
    if (sibling.classList?.contains("message-row") || sibling.querySelector?.(".message-row")) {
      return true;
    }
    sibling = sibling.nextElementSibling;
  }
  return false;
}

export function onLoad(pi) {
  const store = createSuggestionStore(pi);
  const tooltip = createTooltipController(pi);
  const removeStyle = pi.ui.injectStyle(STYLES);

  function NextReplyBubbles({ messageId, sessionId, task }) {
    const anchorRef = useRef(null);
    const [isLast, setIsLast] = useState(true);
    const settled = Boolean(task?.settled);
    const taskIdsKey = Array.isArray(task?.messageIds) ? task.messageIds.join(",") : "";

    const snapshot = useSyncExternalStore(
      store.subscribe,
      () => store.get(sessionId),
      () => EMPTY_STATE,
    );

    useLayoutEffect(() => {
      const node = anchorRef.current;
      if (!node) return;
      const checkPosition = () => {
        const latest = !hasFollowingMessageRow(node);
        setIsLast(latest);
        if (!latest && sessionId) {
          tooltip.hide();
          store.clearTimer(sessionId);
        }
      };
      checkPosition();

      const row = node.closest?.(".message-row");
      const container = row?.parentElement;
      if (!container || typeof MutationObserver === "undefined") return;
      const observer = new MutationObserver(checkPosition);
      observer.observe(container, { childList: true });
      return () => observer.disconnect();
    }, [sessionId, messageId]);

    useEffect(() => {
      if (!sessionId || !messageId) return;
      if (!settled || !isLast) {
        if (!isLast) tooltip.hide();
        return;
      }
      const ids = taskIdsKey ? taskIdsKey.split(",") : [];
      const current = store.get(sessionId);
      if (
        current.status === "ready" &&
        current.suggestions.length > 0 &&
        store.matchesTarget(current, messageId, ids)
      ) {
        return;
      }
      void store.poll(sessionId, messageId, ids, 0, 0);
      return () => {
        store.clearTimer(sessionId);
      };
    }, [sessionId, messageId, settled, isLast, taskIdsKey]);

    useEffect(() => {
      const onScroll = () => tooltip.hide();
      window.addEventListener("scroll", onScroll, true);
      return () => {
        window.removeEventListener("scroll", onScroll, true);
        tooltip.hide();
      };
    }, []);

    const taskMessageIds = taskIdsKey ? taskIdsKey.split(",") : [];
    const showBubbles =
      settled &&
      isLast &&
      snapshot.status === "ready" &&
      snapshot.suggestions.length > 0 &&
      store.matchesTarget(snapshot, messageId, taskMessageIds);

    return React.createElement(
      "div",
      { ref: anchorRef, className: "nr-anchor" },
      showBubbles
        ? React.createElement(
            "div",
            {
              className: "nr-list",
              role: "group",
              "aria-label": "追问推荐",
            },
            snapshot.suggestions.map((text, index) =>
              React.createElement(
                "button",
                {
                  key: `${index}:${text}`,
                  type: "button",
                  className: "nr-bubble",
                  "aria-label": text,
                  onMouseEnter: (event) => tooltip.show(event.currentTarget, text),
                  onMouseLeave: () => tooltip.hide(),
                  onFocus: (event) => tooltip.show(event.currentTarget, text),
                  onBlur: () => tooltip.hide(),
                  onClick: () => {
                    tooltip.hide();
                    void pi.dispatch("composer.insertText", { text }).catch(() => undefined);
                  },
                },
                React.createElement("span", { className: "nr-bubble-icon", "aria-hidden": true }, "↳"),
                React.createElement("span", { className: "nr-bubble-text" }, text),
              ),
            ),
          )
        : null,
    );
  }

  try {
    const removeSlot = pi.slots.register({
      slot: "entryExtra",
      component: NextReplyBubbles,
    });
    disposePlugin = () => {
      removeSlot();
      removeStyle();
      tooltip.dispose();
      store.stop();
    };
  } catch (error) {
    removeStyle();
    tooltip.dispose();
    store.stop();
    throw error;
  }
}

export function onUnload() {
  disposePlugin?.();
  disposePlugin = null;
}
