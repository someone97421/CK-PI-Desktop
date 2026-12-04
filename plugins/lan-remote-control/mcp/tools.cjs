const { publicResult } = require("./public-data.cjs");

const string = (maxLength, description) => ({ type: "string", minLength: 1, maxLength, ...(description && { description }) });
const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const id = string(256);
const title = string(200);
const text = string(200000);
const thinkingLevel = { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "omit"] };
const model = { providerId: id, modelId: id, thinkingLevel };
const limit = { limit: integer(1, 100) };
const page = { cursor: string(2048), ...limit };
const offsetPage = { offset: integer(0, 100000), ...limit };
const session = { sessionId: id };
const project = { projectId: id };
const run = { ...session, runId: id };
const writeKey = { idempotencyKey: string(256, "调用方生成的唯一请求键，重试时复用。") };
const prompt = { ...session, prompt: text, ...writeKey };
const queueItem = { ...session, queueItemId: id };
const time = { ...string(64, "带时区的 ISO 8601 时间戳。"), pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d{1,3})?(?:Z|[+-]\\d\\d:\\d\\d)$" };
const answer = { type: "array", items: string(8192), maxItems: 64 };
const answers = { type: "array", minItems: 1, maxItems: 64, items: { anyOf: [answer, { type: "null" }] } };

const definitions = new Map();
function define(name, description, permission, properties = {}, required = [], extra = {}) {
  const inputSchema = { type: "object", properties, required, additionalProperties: false, ...extra };
  definitions.set(name, { permission, definition: { name, description, inputSchema } });
}
const read = (name, description, properties, required) => define(name, description, "read", properties, required);
const write = (name, description, properties, required, extra) => define(name, description, "write", properties, required, extra);

read("list_projects", "列出项目。");
read("get_current_project", "读取当前选中的项目。");
read("get_project", "读取指定项目。", project, ["projectId"]);
write("select_project", "切换当前项目。", project, ["projectId"]);
write("clear_current_project", "清除当前项目选择。");
read("list_sessions", "分页列出会话，可按项目筛选。", { ...project, ...offsetPage });
read("search_sessions", "按关键词搜索会话。", { ...project, ...offsetPage, query: string(4096) }, ["query"]);
read("get_session", "读取指定会话。", session, ["sessionId"]);
read("list_messages", "分页读取公开的会话消息。", { ...session, ...page }, ["sessionId"]);
read("get_session_todos", "读取会话待办。", session, ["sessionId"]);
read("get_session_usage", "读取会话用量。", session, ["sessionId"]);
read("get_session_changes", "读取会话或指定运行的文件改动概览。", run, ["sessionId"]);
read("list_artifacts", "列出会话产物。", { ...session, ...limit }, ["sessionId"]);
read("read_artifact", "按产物 ID 读取会话产物。", { ...session, artifactId: id }, ["sessionId", "artifactId"]);
read("list_workspace_files", "分页浏览会话当前本地工作区的目录，包含隐藏文件。path 默认为根目录，续页使用 nextOffset。", { ...session, path: string(4096), offset: integer(0, Number.MAX_SAFE_INTEGER), ...limit }, ["sessionId"]);
read("read_workspace_file", "按路径读取会话当前本地工作区文件。默认返回 UTF-8 文本，二进制使用 base64；每次默认 64 KiB、最多 1 MiB，续读使用 nextOffset 字节位置。", { ...session, path: string(4096), offset: integer(0, Number.MAX_SAFE_INTEGER), maxBytes: integer(4, 1048576), encoding: { type: "string", enum: ["utf8", "base64"] } }, ["sessionId", "path"]);
write("open_session", "在桌面打开会话。", session, ["sessionId"]);
write("create_session", "在指定项目中创建会话，可指定模型。", { ...project, title, ...model, ...writeKey }, ["projectId"]);
write("create_temporary_session", "创建无项目归属的临时会话，可指定模型。", { title, ...model, ...writeKey });
write("rename_session", "重命名会话。", { ...session, title }, ["sessionId", "title"]);
write("fork_session", "复制会话，可指定分叉消息。", { ...session, throughMessageId: id, title }, ["sessionId"]);
write("move_session", "把会话移到指定项目。", { ...session, ...project }, ["sessionId", "projectId"]);
read("list_models", "列出可选模型，可按供应商筛选。", { providerId: id });
read("get_session_model", "读取会话的模型和思考级别。", session, ["sessionId"]);
write("set_session_model", "设置会话的模型或思考级别。", { ...session, ...model }, ["sessionId"], { minProperties: 2 });
read("get_run_status", "读取运行状态；runId 或 queueItemId 二选一。排队开始后返回实际 runId。", { ...run, queueItemId: id }, ["sessionId"]);
read("list_queue", "读取会话的提示队列。", session, ["sessionId"]);
read("list_subtasks", "列出会话子任务。", { ...session, ...limit }, ["sessionId"]);
read("list_pending_inputs", "列出会话等待回答的问题。", session, ["sessionId"]);
read("list_pending_approvals", "列出会话等待处理的审批。", session, ["sessionId"]);
write("send_prompt", "向会话发送提示。", prompt, ["sessionId", "prompt"]);
write("enqueue_prompt", "将提示加入会话队列。", prompt, ["sessionId", "prompt"]);
write("send_queue_item_now", "复用桌面「立即发送」，将已有队列消息插入 sessionId 中正在运行的指定 runId，不停止或新开一轮。queueItemId 取自 list_queue；错轮或目标已结束时拒绝，队列项仍按原队列规则处理。", { ...queueItem, runId: id }, ["sessionId", "queueItemId", "runId"]);
write("update_queue_item", "将尚未执行的队列项上移或下移。", { ...queueItem, direction: { type: "string", enum: ["up", "down"] } }, ["sessionId", "queueItemId", "direction"]);
write("cancel_queue_item", "取消尚未执行的队列项。", queueItem, ["sessionId", "queueItemId"]);
write("answer_question", "回答等待中的问题。answers 按问题顺序排列，null 代表跳过。", { ...session, requestId: id, answers }, ["sessionId", "requestId", "answers"]);
write("stop_run", "请求运行正常收尾。", run, ["sessionId", "runId"]);
write("abort_run", "立即取消指定运行。", run, ["sessionId", "runId"]);
read("list_work_updates", "按时间范围分页读取公开的工作进展。", { start: time, end: time, ...session, ...project, ...page }, ["start", "end"]);

read("get_run_events", "增量读取运行事件。续读时带上返回的 epoch 和 afterSeq。", { ...run, afterSeq: integer(0, Number.MAX_SAFE_INTEGER), epoch: id }, ["sessionId", "runId"]);
read("subscribe_run", "订阅指定运行的实时事件，返回公开快照和续读位置。", run, ["sessionId", "runId"]);
read("unsubscribe_run", "取消当前连接对指定运行的实时事件订阅。", run, ["sessionId", "runId"]);

function valid(schema, value) {
  if (schema.anyOf) return schema.anyOf.some((entry) => valid(entry, value));
  switch (schema.type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value) &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
        schema.required.every((key) => Object.hasOwn(value, key)) &&
        (schema.minProperties === undefined || Object.keys(value).length >= schema.minProperties) &&
        Object.entries(value).every(([key, entry]) => Object.hasOwn(schema.properties, key) && valid(schema.properties[key], entry));
    case "string": {
      if (typeof value !== "string" || (schema.enum && !schema.enum.includes(value))) return false;
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) return false;
      if (schema.maxLength === undefined) return true;
      const length = [...value].length;
      return length >= schema.minLength && length <= schema.maxLength;
    }
    case "integer":
      return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
    case "array":
      return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= schema.maxItems &&
        Array.from(value).every((entry) => valid(schema.items, entry));
    case "null":
      return value === null;
  }
}

function toolError(code, message) {
  return Object.assign(new Error(message), { code });
}

function createTools({ desktop, events }) {
  return {
    list(permission) {
      if (permission !== "read" && permission !== "write") return [];
      return Array.from(definitions.values())
        .filter((entry) => permission === "write" || entry.permission === "read")
        .map(({ definition }) => structuredClone(definition));
    },
    async call(name, args = {}, context) {
      const entry = definitions.get(name);
      if (!entry) throw toolError("NOT_FOUND", "未知的 MCP 工具。");
      if (!context?.actorId || !["read", "write"].includes(context.permission) ||
        (entry.permission === "write" && context.permission !== "write")) {
        throw toolError("FORBIDDEN", "当前连接没有调用该工具的权限。");
      }
      if (!valid(entry.definition.inputSchema, args)) throw toolError("INVALID_ARGUMENT", "参数不符合工具定义。");
      switch (name) {
        case "get_run_events":
          return events.get(args);
        case "subscribe_run":
          return { ...(await events.snapshot(args)), subscribed: true };
        case "unsubscribe_run":
          return { ...args, subscribed: false };
        case "send_prompt":
        case "enqueue_prompt": {
          await events.ensure(args.sessionId);
          const current = context.authorize ? context.authorize() : context;
          if (current?.actorId !== context.actorId || current.permission !== "write") {
            throw toolError("FORBIDDEN", "当前连接没有调用该工具的权限。");
          }
          return desktop.invoke({ operation: "connector/call", args: [name, args, context.actorId] });
        }
        default:
          return publicResult(name, await desktop.invoke({ operation: "connector/call", args: [name, args, context.actorId] }));
      }
    },
  };
}

module.exports = { createTools };
