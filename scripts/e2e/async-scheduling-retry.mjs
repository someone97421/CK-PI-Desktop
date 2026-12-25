import assert from "node:assert/strict";
import { catalogs } from "../../packages/i18n/dist/index.js";

export function createRetryScenario() {
  const prompt = "Review the truncated samples and retry the same delegation.";
  const reports = [];
  let workers = 0;
  let receipts = 0;
  function respond(messages, send) {
    const users = messages.filter(m => m.role === "user");
    const sample = JSON.stringify(users.at(-1)?.content).match(/Inspect retry sample (\d+)/);
    if (sample) {
      assert.equal(Number(sample[1]), ++workers);
      assert.ok(workers <= 4, "paused work must never restart");
      send({ content: `Partial result ${workers}` }, "length");
      return true;
    }
    if (!JSON.stringify(users).includes(prompt)) return false;
    assert.equal(users.length, 1);
    const last = messages.at(-1);
    if (last.role === "tool" && last.tool_call_id.startsWith("attempt_")) {
      assert.equal(last.tool_call_id, `attempt_${reports.length + 1}`);
      assert.match(last.content, reports.length ? /resumed as execution/ : /started/);
      send({ content: `Attempt ${++receipts} running.` });
      return true;
    }
    if (last.role === "tool") {
      assert.match(last.content, /^Subagent results\./);
      const payload = JSON.parse(last.content.trim().split("\n").at(-1));
      assert.equal(receipts, reports.length + 1);
      assert.ok(receipts <= 3);
      assert.equal(payload.consecutiveIdenticalFailures, receipts === 1 ? undefined : receipts);
      const item = receipts === 1 ? payload : payload.reports[0];
      assert.equal(item.status, "failed");
      assert.equal(item.reportKind, "partial");
      assert.equal(item.report, `Partial result ${receipts}`);
      assert.equal(item.error.code, "SUBAGENT_OUTPUT_TRUNCATED");
      assert.equal(item.error.resumeId, item.delegationId);
      assert.equal(item.error.charactersProduced, item.report.length);
      if (reports.length) assert.equal(item.delegationId, reports[0].delegationId);
      reports.push(item);
    } else {
      assert.equal(last.role, "user");
      assert.equal(workers, 0);
    }
    const number = reports.length + 1;
    const task = `Inspect retry sample ${number}`;
    const args = reports.length
      ? { delegationId: reports[0].delegationId, instruction: task, expectedExecution: reports.length }
      : { agent: "explorer", task, description: task };
    send({ tool_calls: [{ index: 0, id: `attempt_${number}`, type: "function",
      function: { name: reports.length ? "TaskResume" : "Task", arguments: JSON.stringify(args) } }] });
    return true;
  }
  async function run({ invoke, page, sessionId, until }) {
    assert.equal((await invoke("agentPrompt", { sessionId, content: prompt })).ok, true);
    const warnings = Object.values(catalogs).map(catalog => `Task × 1 · ${catalog.taskDock.toastCircuitBreakerTripped}`);
    const history = await until(async () => {
      const rows = (await invoke("sessionGet", { id: sessionId })).data.session.messages;
      return receipts === 4 && rows.some(m => m.role === "system" && warnings.includes(m.content)) && rows;
    }, "fourth identical failure pauses the delegation");
    assert.equal(await page.evaluate(`!!document.querySelector('.asktool-question')`), false);
    assert.equal(history.filter(m => !m.parentToolCallId && m.role === "user").length, 1);
    const tasks = history.filter(m => m.toolName === "TaskExecution" && m.toolResult.details.phase === "finished");
    assert.equal(tasks.length, 4);
    const saved = history.filter(m => m.toolName === "TaskReport" && m.role === "tool");
    assert.equal(saved.length, 3);
    assert.equal(new Set(saved.map(m => m.id)).size, 3);
    for (const [i, task] of tasks.entries()) {
      const row = task.toolResult.details;
      assert.equal(row.delegationId, reports[0].delegationId);
      assert.equal(row.status, "failed");
      assert.equal(row.report, `Partial result ${i + 1}`);
      assert.equal(row.reportKind, "partial");
    }
    const snapshot = await until(async () => {
      const data = (await invoke("subagentsList", sessionId)).data;
      return data.pendingDeliveryCount === 0 && data;
    }, "paused report acknowledged");
    assert.equal(snapshot.subagents.length, 1);
    assert.equal(snapshot.subagents[0].execution, 4);
    assert.equal(workers, 4);
  }
  return { respond, run };
}
