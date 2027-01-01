import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { conversationSnapshot, exportDocument, exportMarkdown, exportSession } = await import("../src/lib/session-export.ts");
const { api } = await import("../src/lib/api.ts");
const createdAt = "2026-12-29T05:00:00Z";
const row = (id, role, content, fields) => ({ id, role, content, createdAt, status: "complete", ...fields });

test("对话导出保留正文和用量，去重待写消息，不泄露回放、工具内容和附件路径", () => {
  const user = row("u", "user", "@/private/截图.png", {
    attachments: [{ name: "截图.png", kind: "image", ref: "/private/截图.png", inlinePath: "@/private/截图.png" }],
  });
  const answer = row("a", "assistant", '结果:codex-annotation{index="1"}\n\n```js\nconst n = 2;\n```', {
    thinking: "PRIVATE", modelId: "m", providerReplay: { blocks: [{ signature: "PRIVATE" }] },
    usage: { inputTokens: 14, outputTokens: 6, totalTokens: 20, thinkingLevel: "high" },
  });
  const files = new Map();
  const snapshot = conversationSnapshot("id", "示例", {
    messages: [row("s", "system", "PRIVATE"), user, row("t", "tool", "PRIVATE", {
      toolName: "Read", toolArgs: { path: "PRIVATE" }, toolResult: "PRIVATE", toolStatus: "success",
    }), answer], pending: [answer],
    compactions: [1, 2].map(generation => ({ id: `c${generation}`, generation, throughMessageId: "a", summary: "PRIVATE", createdAt })),
  }, [{ content: "整理", status: "completed", priority: "high" }], files);
  assert.deepEqual(snapshot.messages.map(m => m.role), ["user", "assistant", "compaction", "compaction"]);
  assert.equal(snapshot.usage.totalTokens, 20);
  assert.equal(snapshot.messages[1].turn.tools[0].name, "Read");
  assert.equal(files.get("u")[0].ref, "/private/截图.png");
  const md = exportMarkdown(exportDocument(snapshot, true));
  assert.match(md, /结果\[1\]\n\n```js\nconst n = 2;\n```/);
  assert.match(md, /m high/);
  assert.match(md, /任务清单/);
  assert.doesNotMatch(JSON.stringify(snapshot) + md, /PRIVATE|\/private|codex-annotation/);
});

test("仅导出成功的生成图片与子代理最终报告，不展开子代理流水", () => {
  const messages = [
    row("u", "user", "生成图片"),
    row("job", "tool", "", { toolName: "Task", toolCallId: "call", toolArgs: { agent: "worker" },
      toolResult: { details: { delegationId: "d", reportKind: "final", report: "已完成" } } }),
    row("nested", "assistant", "PRIVATE", { parentToolCallId: "call" }),
    row("pic", "tool", "", { toolName: "GenerateImages", toolResult: { details: { kind: "generated-images", results: [
      { status: "succeeded", path: "/private/example.png" }, { status: "failed", path: "/private/failure.png" },
    ] } } }),
    row("error", "assistant", "", { status: "error", error: { code: "FAILED", message: "请求失败", details: "PRIVATE" } }),
  ];
  const snapshot = conversationSnapshot("id", "示例", { messages, pending: [], compactions: [] }, []);
  assert.equal(snapshot.messages.find(m => m.role === "agent").content, "已完成");
  assert.equal(snapshot.messages.find(m => m.id === "pic").attachments[0].name, "example.png");
  assert.equal(snapshot.messages.at(-1).content, "请求失败");
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|\/private|failure.png/);
});

test("原生 Pi 对话向前分页，选择的非当前会话按原顺序导出，取消另存为不报成功", async t => {
  const messages = Array.from({ length: 503 }, (_, i) => row(`m${i}`, "user", String(i)));
  t.mock.method(api, "getSession", async (id, { messageBefore = messages.length, messageLimit }) => {
    assert.equal(id, "native-pi:test");
    const start = Math.max(0, messageBefore - messageLimit);
    return { session: { messages: messages.slice(start, messageBefore), updatedAt: createdAt, messageStart: start, hasMoreBefore: start > 0 } };
  });
  t.mock.method(api, "saveSessionExport", async ({ title, format, content }) => {
    assert.equal(title, "原生对话");
    assert.equal(format, "json");
    assert.deepEqual(JSON.parse(content).messages.map(m => m.id), messages.map(m => m.id));
    return false;
  });
  assert.equal(await exportSession({ source: "pi-native", id: "native-pi:test" }, "原生对话", "json", true), false);
  assert.equal(api.getSession.mock.callCount(), 2);
});

test("导出历史版本冲突给出重试提示，不写残缺文件，也不掩盖其他错误", async t => {
  const session = { id: "busy" };
  let failure = new Error("Error invoking remote method: transcript changed during history paging");
  t.mock.method(api, "getTodos", async () => ({ todos: [] }));
  t.mock.method(api, "readSessionExport", async () => { throw failure; });
  t.mock.method(api, "saveSessionExport", async () => true);
  await assert.rejects(exportSession(session, "对话", "md", true), /对话内容发生了变化.*本轮结束/);
  failure = new Error("Invalid or changed transcript window while restoring session history");
  await assert.rejects(exportSession(session, "Chat", "pdf", false), /wait for the current turn/);
  failure = new Error("Session not found");
  await assert.rejects(exportSession(session, "对话", "json", true), error => error === failure);
  assert.equal(api.saveSessionExport.mock.callCount(), 0);
});
