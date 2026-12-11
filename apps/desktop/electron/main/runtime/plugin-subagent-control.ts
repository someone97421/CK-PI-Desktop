import { parsePluginSubagentModels } from "@pi-desktop/shared";
import type { PluginRuntime } from "../plugin-runtime";
import type { McpServerClient } from "../plugin-mcp";

function mcpPayload(reply: unknown): Record<string, unknown> {
  const blocks = (reply as { content?: { type: string; text?: string }[] } | null)?.content;
  const text = Array.isArray(blocks) && blocks.find((block) => block.type === "text")?.text;
  if (!text) throw new Error("子代理执行器未返回 MCP 文本结果");
  const payload = JSON.parse(text);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("子代理执行器返回了无效结果");
  return payload;
}

/** 一个 sidecar 一份控制表。后续调用绑定原会话、插件实例和 runId。 */
export function createPluginSubagentControl(plugins: PluginRuntime, active: (pluginId: string, sessionId: string) => boolean) {
  type Run = { client: McpServerClient; pluginId: string; runId?: string; cancelled: boolean };
  const runs = new Map<string, Run>();
  let closed = false;
  return {
    async call(params: Record<string, unknown>) {
      const { sessionId, serverId: pluginId, delegationId, toolName, args } = params;
      if (closed || typeof sessionId !== "string" || typeof pluginId !== "string" || typeof delegationId !== "string" || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("无效的子代理控制请求");
      const id = JSON.stringify([sessionId, pluginId, delegationId]);
      const input = args as Record<string, unknown>;
      const client = plugins.subagentExecutorClient(pluginId);
      if (toolName === "start") {
        const decl = plugins.getLoaded(pluginId)?.manifest.contributes?.subagentExecutor;
        if (!client || !decl || !active(pluginId, sessionId)) throw new Error("此项目的子代理执行器未启用");
        if (runs.has(id)) throw new Error("不能重复派发同一子任务");
        const run: Run = { pluginId, client, cancelled: false };
        runs.set(id, run);
        try {
          const settings = await plugins.getPluginSettings(pluginId);
          if (!parsePluginSubagentModels(settings.find((s) => s.key === decl.modelsSetting)?.value).some((m) => m.id === input.model)) throw new Error("此子代理模型未启用");
          const result = await client.callTool(toolName, input, undefined, () => {
            if (closed || run.cancelled || !active(pluginId, sessionId) || plugins.subagentExecutorClient(pluginId) !== client) throw new Error("子代理执行器已不可用");
          });
          const { runId } = mcpPayload(result);
          if (typeof runId !== "string" || !runId) throw new Error("子代理执行器缺少 runId");
          run.runId = runId;
          if (closed || run.cancelled) {
            if (plugins.subagentExecutorClient(pluginId) === client && client.isConnected()) await client.callTool("stop", { runId });
            throw new Error("子代理派单已撤销");
          }
          return result;
        } catch (error) { runs.delete(id); throw error; }
      }
      if (toolName !== "poll" && toolName !== "guide" && toolName !== "stop") throw new Error("未知的子代理操作");
      const run = runs.get(id);
      if (!run || run.client !== client) { runs.delete(id); throw new Error("子代理运行已失效"); }
      if (toolName === "stop" && input.runId === undefined) {
        run.cancelled = true;
        if (run.runId) { runs.delete(id); await client.callTool("stop", { runId: run.runId }); }
        return { content: [{ type: "text", text: "{}" }] };
      }
      if (!run.runId || run.runId !== input.runId) throw new Error("子代理运行标识不匹配");
      const result = await client.callTool(toolName, input, undefined, () => {
        if (plugins.subagentExecutorClient(pluginId) !== client || (toolName !== "stop" && !active(pluginId, sessionId))) throw new Error("子代理执行器已不可用");
      });
      if (toolName === "poll" && ["completed", "failed", "stopped"].includes(String(mcpPayload(result).status))) runs.delete(id);
      return result;
    },
    close() {
      closed = true;
      for (const { client, pluginId, runId } of runs.values()) {
        if (runId && plugins.subagentExecutorClient(pluginId) === client && client.isConnected()) void client.callTool("stop", { runId }).catch(() => undefined);
      }
      runs.clear();
    },
  };
}
