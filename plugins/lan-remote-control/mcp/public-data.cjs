function publicText(value) {
  if (typeof value !== "string") return undefined;
  return value
    .replace(/<(think|thinking|analysis)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[已隐藏]")
    .replace(/(\b(?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi, "$1[已隐藏]")
    .replace(/(\b(?:api[-_ ]?key|(?:access|refresh|auth)[-_ ]?token|token|client[-_ ]?secret|secret[-_ ]?key|password|passwd|authorization|cookie|set-cookie)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])+(?:"|$)|'(?:\\.|[^'\\\r\n])+(?:'|$)|(?:bearer|basic)\s+[^\s,;]+|[^\s,;\]}"']+)/gi, "$1[已隐藏]")
    .replace(/(\b(?:bearer|basic)\s+)[a-z0-9+/._=~-]+/gi, "$1[已隐藏]")
    .replace(/\b(?:pi_(?:key|oauth|refresh|client)_|sk-(?:proj-)?|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[a-z0-9_-]+/gi, "[已隐藏]");
}

function fields(row, strings = [], numbers = [], booleans = []) {
  const result = {};
  for (const key of strings) {
    const value = publicText(row[key]);
    if (value !== undefined) result[key] = value;
  }
  for (const key of numbers) {
    if (Number.isFinite(row[key])) result[key] = row[key];
  }
  for (const key of booleans) {
    if (typeof row[key] === "boolean") result[key] = row[key];
  }
  return result;
}

function rows(value, project) {
  return Array.isArray(value) ? value.flatMap((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return [];
    const projected = project(row, index);
    return projected ? [projected] : [];
  }) : [];
}

function textRows(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string").map(publicText) : [];
}

function visibleContent(content) {
  if (typeof content === "string") return publicText(content);
  if (Array.isArray(content)) {
    return rows(content, (block) => block.type === "text" && typeof block.text === "string"
      ? { type: "text", text: publicText(block.text) } : undefined);
  }
}

function publicMessage(row) {
  if (row.modelSystem || !["user", "assistant", "tool"].includes(row.role)) return undefined;
  const message = fields(row, ["id", "role", "sessionId", "runId", "turnId", "taskId", "status", "createdAt", "parentToolCallId", "agentName"], [], ["steering"]);
  if (row.role === "tool") {
    return { ...message, ...fields(row, ["toolCallId", "toolName", "toolStatus"], [], ["isError"]) };
  }
  const content = visibleContent(row.content);
  return { ...message, ...fields(row, ["modelId", "providerId"]), ...(content !== undefined && { content }) };
}

function publicItem(row) {
  const base = fields(row, ["id", "turnId", "itemType", "status", "createdAt", "parentToolCallId", "agentName"], ["sequence"]);
  switch (row.itemType) {
    case "message": {
      const message = row.content && publicMessage(row.content);
      return message ? { ...base, content: message } : undefined;
    }
    case "tool":
      return { ...base, content: fields(row.content ?? {}, ["toolCallId", "toolName"], [], ["isError"]) };
  }
}

function publicInput(row) {
  const id = row.id ?? row.requestId;
  return {
    ...fields(row, ["sessionId", "turnId", "expiresAt", "parentToolCallId", "agentName", "toolCallId"]),
    ...(typeof id === "string" && { id: publicText(id) }),
    questions: rows(row.questions, (question, index) => ({
      ...fields(question, ["question"], [], ["multiSelect"]),
      id: publicText(question.id ?? `${id}:${index}`),
      options: textRows(question.options?.map((option) => typeof option === "string" ? option : option?.label)),
    })),
  };
}

function publicApproval(row) {
  const approval = fields(row, ["id", "requestId", "sessionId", "runId", "turnId", "kind", "toolName", "risk", "expiresAt", "parentToolCallId", "agentName"], ["revision"]);
  return { ...approval, allowedDecisions: textRows(row.allowedDecisions), allowedPermissionModes: textRows(row.allowedPermissionModes) };
}

function publicTurn(row) {
  return fields(row, ["id", "sessionId", "status", "admission", "createdAt", "startedAt", "endedAt"], ["queuePosition", "revision"]);
}

function publicWorkUpdate(row) {
  const entry = fields(row, ["id", "date", "day", "sessionId", "sessionTitle", "messageId", "role", "runId", "turnId", "projectId", "projectPath", "status", "kind", "createdAt", "updatedAt", "startedAt", "endedAt", "title", "summary", "text", "description"]);
  for (const key of ["runId", "projectId", "projectPath"]) if (row[key] === null) entry[key] = null;
  const content = visibleContent(row.content);
  if (content !== undefined) entry.content = content;
  for (const key of ["messages", "highlights", "changes", "nextSteps"]) {
    if (!Array.isArray(row[key])) continue;
    entry[key] = key === "messages" ? rows(row[key], publicMessage) : textRows(row[key]);
  }
  return entry;
}

function publicPage(value, projectors) {
  const project = Object.values(projectors)[0];
  if (Array.isArray(value)) return rows(value, project);
  if (value === null || value === undefined) return value;
  const result = fields(value, ["sessionId", "start", "end", "cursor", "nextCursor", "coverage"], ["total", "revision"], ["hasMore", "partial"]);
  if (value.nextCursor === null) result.nextCursor = null;
  for (const [key, projector] of Object.entries(projectors)) {
    if (Array.isArray(value[key])) result[key] = rows(value[key], projector);
  }
  return result;
}

function publicResult(name, value) {
  switch (name) {
    case "read_project_files":
    case "edit_project_files":
      // 源码和逐文件回执不走消息过滤，只隐藏连接器凭据。
      return JSON.parse(JSON.stringify(value).replace(/pi_(?:key|oauth|refresh|client)_[A-Za-z0-9_-]{43}/g, "[已隐藏凭据]"));
    case "list_messages":
      return publicPage(value, { messages: publicMessage, items: (row) => row.itemType ? publicItem(row) : publicMessage(row) });
    case "list_work_updates":
      return publicPage(value, { updates: publicWorkUpdate, items: publicWorkUpdate, entries: publicWorkUpdate });
    case "list_pending_inputs":
      return publicPage(value, { inputs: publicInput, pendingInputs: publicInput, items: publicInput });
    case "list_pending_approvals":
      return publicPage(value, { approvals: publicApproval, pendingApprovals: publicApproval, items: publicApproval });
    default:
      return value;
  }
}

function publicSnapshot(raw, sessionId, runId) {
  if (!raw) return null;
  const activeTurn = raw.activeTurn?.id === runId ? publicTurn(raw.activeTurn) : undefined;
  const queued = raw.queuedTurns.find((turn) => turn.id === runId);
  const items = new Map(raw.items.map((item) => [item.id, item]));
  for (const item of raw.activeItems) items.set(item.id, item);
  return {
    sessionId, runId,
    ...fields(raw, ["generatedAt"], ["revision"], ["hasMoreHistory"]),
    ...(activeTurn && { activeTurn }),
    ...(queued && { queuedTurn: publicTurn(queued) }),
    items: rows([...items.values()].filter((item) => item.turnId === runId), publicItem),
    pendingInputs: rows(raw.pendingInputs.filter((entry) => entry.turnId === runId), publicInput),
    pendingApprovals: rows(raw.pendingApprovals.filter((entry) => entry.turnId === runId), publicApproval),
  };
}

module.exports = { publicText, publicInput, publicApproval, publicResult, publicSnapshot };
