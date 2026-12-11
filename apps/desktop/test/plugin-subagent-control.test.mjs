import assert from "node:assert/strict";
import test from "node:test";
import { createPluginSubagentControl } from "../electron/main/runtime/plugin-subagent-control.ts";

const reply = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

test("同一派单可以在启动失败后换模型，迟到的旧请求不能影响新运行", async () => {
  const failed = reply({ status: "failed", canFallbackBeforeStart: true, cursor: 0, events: [] });
  let finishOldPoll;
  const oldPoll = new Promise((resolve) => { finishOldPoll = resolve; });
  const controls = [];
  let firstPoll = true;
  const client = {
    async callTool(tool, args, _signal, beforeDispatch) {
      if (tool === "guide" && args.runId === "primary") await oldPoll;
      beforeDispatch?.();
      if (tool === "start") return reply({ runId: args.model });
      if (tool === "poll" && args.runId === "primary") {
        if (!firstPoll) return failed;
        firstPoll = false;
        return oldPoll;
      }
      controls.push([tool, args.runId]);
      return reply({});
    },
  };
  const control = createPluginSubagentControl({
    subagentExecutorClient: () => client,
    getLoaded: () => ({ manifest: { contributes: { subagentExecutor: { modelsSetting: "models" } } } }),
    getPluginSettings: async () => [{ key: "models", value: JSON.stringify(["primary", "backup"].map(id => ({ id, name: id }))) }],
  }, () => true);
  const call = (toolName, args) => control.call({ sessionId: "session", serverId: "plugin", delegationId: "delegate", toolName, args });

  assert.deepEqual(await call("start", { model: "primary" }), reply({ runId: "primary" }));
  await assert.rejects(call("start", { model: "backup" }), /不能重复派发/);
  const latePoll = call("poll", { runId: "primary", cursor: 0 });
  const lateGuide = assert.rejects(call("guide", { runId: "primary", instruction: "迟到的旧指导" }), /执行器已不可用/);
  assert.deepEqual(await call("poll", { runId: "primary", cursor: 0 }), failed);
  assert.deepEqual(await call("start", { model: "backup" }), reply({ runId: "backup" }));

  finishOldPoll(failed);
  assert.deepEqual(await latePoll, failed);
  await lateGuide;
  await assert.rejects(call("guide", { runId: "primary", instruction: "旧指导" }), /运行标识不匹配/);
  await assert.rejects(call("stop", { runId: "primary" }), /运行标识不匹配/);
  await call("guide", { runId: "backup", instruction: "新指导" });
  await assert.rejects(call("release", { runId: "backup" }), /不能释放/);
  await call("stop", { runId: "backup" });
  await assert.rejects(call("release", { runId: "primary" }), /运行标识不匹配/);
  await call("release", { runId: "backup" });
  await assert.rejects(call("guide", { runId: "backup", instruction: "结束后" }), /运行已失效/);
  assert.deepEqual(controls, [["guide", "backup"], ["stop", "backup"]]);
});
