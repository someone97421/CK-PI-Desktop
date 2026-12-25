import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { assistantContent, usageToPi } from "./agent-messages.js";
import { CHECKPOINT_TRUNCATION_MARKER } from "./compaction-tail.js";
import { estimateOutputCapInputTokens, truncateTextWithinOutputCap } from "./output-cap.js";
import { ESTIMATED_TEXT_CHARS_PER_TOKEN, estimateTokens } from "./pi-runtime-estimates.js";

export function userMessageTextForCheckpoint(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) =>
      block.type === "text"
        ? block.text
        : `[${block.type} content omitted from checkpoint]`,
    )
    .join("\n");
}

function truncateUserMessageForCheckpoint(
  message: UserMessage,
  tokenBudget: number,
): UserMessage {
  const text = userMessageTextForCheckpoint(message);
  const ceiling = Math.max(
    1,
    Math.floor(tokenBudget * ESTIMATED_TEXT_CHARS_PER_TOKEN),
  );
  return {
    ...message,
    content: truncateTextWithinOutputCap(
      text,
      tokenBudget,
      CHECKPOINT_TRUNCATION_MARKER,
      ceiling,
    ),
  };
}

function retainedTokens(message: UserMessage | AssistantMessage): number {
  return Math.max(estimateTokens(message), estimateOutputCapInputTokens({ messages: [message] }));
}

export function selectRetainedUserMessages(
  candidates: UserMessage[],
  maxTokens: number,
): UserMessage[] {
  const selected: UserMessage[] = [];
  let remaining = Math.max(0, maxTokens);
  for (let index = candidates.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = candidates[index];
    const tokens = retainedTokens(message);
    if (tokens <= remaining) {
      selected.push(message);
      remaining -= tokens;
      continue;
    }
    selected.push(truncateUserMessageForCheckpoint(message, remaining));
    break;
  }
  return selected.reverse();
}

/** 从最近的请求往前选；只允许进行中的请求单独占用预算，历史问答整轮取舍。 */
export function selectRetainedTurns(
  messages: AgentMessage[], active: boolean, turns: number | "auto", maxTokens: number,
): RetainedMessage[] {
  if (turns === 0 && !active) return [];
  const selected: RetainedMessage[] = [];
  let remaining = maxTokens;
  let completed = 0;
  let last: AgentMessage | undefined;
  for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
    const message = messages[i];
    if (message.role === "assistant" || message.role === "toolResult") {
      // 只取本轮最后一条主回复，工具前的进度文字不能冒充最终答案。
      last ??= message;
      continue;
    }
    if (message.role !== "user") continue;
    if (turns === 0) return selectRetainedUserMessages([message], remaining);
    const user: UserMessage = { role: "user", content: userMessageTextForCheckpoint(message), timestamp: message.timestamp };
    const text = !active && last?.role === "assistant" && last.stopReason === "stop" &&
      !(Array.isArray(last.content) && last.content.some(block => block.type === "toolCall"))
      ? assistantContent(last.content).text : undefined;
    if (last?.role === "assistant" && text?.trim()) {
      const reply: AssistantMessage = {
        role: "assistant", content: [{ type: "text", text }], timestamp: last.timestamp,
        api: last.api, provider: last.provider, model: last.model, stopReason: "stop", usage: usageToPi(undefined),
      };
      const cost = retainedTokens(user) + retainedTokens(reply);
      if (cost > remaining) break;
      selected.push(reply, user);
      remaining -= cost;
      if (++completed === turns) break;
    } else if (active) {
      const cost = retainedTokens(user);
      selected.push(cost > remaining ? truncateUserMessageForCheckpoint(user, remaining) : user);
      remaining -= cost;
    }
    active = false;
    last = undefined;
  }
  return selected.reverse();
}

type RetainedMessage = UserMessage | AssistantMessage;

export function retainedTailTokens(tail: RetainedMessage[]): number {
  return tail.reduce((sum, message) => sum + retainedTokens(message), 0);
}

export function shrinkRetainedTail(tail: RetainedMessage[], budget: number): RetainedMessage[] {
  const newest = tail.at(-1);
  if (!newest) return [];
  if (tail.every(message => message.role === "user")) {
    return [...selectRetainedUserMessages(tail.slice(0, -1), Math.max(0, budget - retainedTokens(newest))), newest];
  }
  // 历史问答成对保留，进行中的请求不裁切。
  const active = newest.role === "user";
  const history = active ? tail.slice(0, -1) : tail;
  const kept = selectRetainedTurns(history, false, "auto", budget - (active ? retainedTokens(newest) : 0));
  if (active) kept.push(newest);
  return kept;
}
