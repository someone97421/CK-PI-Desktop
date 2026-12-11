'use strict';

const { randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const { isAbsolute } = require('node:path');
const { createInterface } = require('node:readline');
const { Acp, ACCOUNT_DISABLED, accountDisabled, applyConfig, describe, listModels, selectContext, selectedModels, textBlock } = require('./agy');

const schema = properties => ({ type: 'object', properties, required: Object.keys(properties).filter(key => key !== 'thinkingLevel'), additionalProperties: false });
const string = { type: 'string', minLength: 1 };
const runId = string;
const instruction = string;
const tools = [
  { name: 'list_models', description: '读取本机 Antigravity CLI 提供的模型。', inputSchema: schema({}) },
  { name: 'start', description: '使用已选模型启动子代理任务。', inputSchema: schema({ cwd: string, model: string, systemPrompt: { type: 'string' }, task: string, thinkingLevel: string }) },
  { name: 'poll', description: '从游标处读取子代理增量进度和结果。', inputSchema: schema({ runId, cursor: { type: 'integer', minimum: 0 } }) },
  { name: 'guide', description: '向运行中的子代理追加指导。', inputSchema: schema({ runId, instruction }) },
  { name: 'stop', description: '停止子代理任务。', inputSchema: schema({ runId }) },
  { name: 'resume', description: '以 Antigravity 会话的原有上下文继续已结束的任务。', inputSchema: schema({ runId, instruction }) },
];

const runs = new Map();
const children = new Set();
let closing = false;

const { toolReportMultiplier } = require('./report-settings');

async function readSettings(model) {
  const values = JSON.parse(await readFile(process.env.PI_AGY_SETTINGS_FILE, 'utf8'));
  if (!selectedModels(values.selectedModels).some(entry => entry.id === model)) throw new Error('此模型未在 Antigravity 插件面板选中。');
  return values;
}

function launch(context, cwd, flags) {
  if (closing) throw new Error('Antigravity MCP 服务已关闭。');
  const acp = new Acp(context, cwd, flags);
  children.add(acp);
  return acp;
}

function close(acp) {
  children.delete(acp);
  acp.close();
}

// 限制单事件和单页大小，避免超过宿主的 MCP stdio 报文上限。
function compact(value) {
  if (value === undefined) return value;
  const json = JSON.stringify(value);
  return json.length > 32_768 ? `${json.slice(0, 32_768)}…（内容已截断）` : value;
}

function handleUpdate(run, params) {
  if (!run.acceptUpdates || params?.sessionId !== run.sessionId) return;
  run.hasPromptActivity = true;
  const u = params.update;
  if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
    const { text } = u.content;
    run.text += text;
    for (let i = 0; i < text.length; i += 32_768) run.events.push({ kind: 'text', text: text.slice(i, i + 32_768) });
  }
  if (u?.sessionUpdate !== 'tool_call' && u?.sessionUpdate !== 'tool_call_update') return;
  if (typeof u.toolCallId !== 'string') return;
  const previous = run.tools.get(u.toolCallId);
  const terminal = u.status === 'completed' ? 'success' : u.status === 'failed' ? 'error' : undefined;
  const event = {
    kind: 'tool', id: u.toolCallId,
    name: u.name ?? previous?.name ?? u.title ?? u.kind ?? 'Antigravity 工具',
    status: terminal ?? previous?.status ?? 'running',
    args: u.rawInput !== undefined || u.args !== undefined ? compact(u.rawInput ?? u.args) : previous?.args,
    result: u.rawOutput !== undefined || u.content !== undefined ? compact(u.rawOutput ?? u.content) : previous?.result,
  };
  if (JSON.stringify(previous) === JSON.stringify(event)) return;
  run.tools.set(event.id, event);
  run.events.push(event);
}

function enqueue(input, settings, previous) {
  const multiplier = toolReportMultiplier(settings.toolReportMultiplier);
  const context = previous?.context ?? selectContext();
  const acp = launch(context, input.cwd, { sandbox: settings.terminalSandbox === true, autoApprove: true });
  const run = {
    id: randomUUID(), input, context, acp, status: 'running', events: [], text: '', tools: new Map(),
    guides: new Set(), stopping: false, sessionId: previous?.sessionId,
  };
  run.ready = new Promise(resolve => { run.resolveReady = resolve; });
  runs.set(run.id, run);
  void execute(run, previous);
  return { runId: run.id, toolReportMultiplier: multiplier };
}

const disabled = () => ({ error: ACCOUNT_DISABLED, errorCode: 'ACCOUNT_DISABLED' });

// 每个 session/prompt 的终态回执只处理一次；usage_update 是窗口占用，不是消耗。
function recordPromptUsage(run, usage) {
  if (!usage) return;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (![usage.inputTokens, usage.outputTokens, usage.totalTokens].every(count)) return;
  const total = run.usage ??= {};
  for (const [key, n] of Object.entries({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens, cacheReadTokens: usage.cachedReadTokens,
    cacheWriteTokens: usage.cachedWriteTokens, reasoningTokens: usage.thoughtTokens })) {
    if (count(n)) total[key] = (total[key] ?? 0) + n;
  }
}

async function execute(run, previous) {
  const { acp } = run;
  const { cwd, model, thinkingLevel, systemPrompt, task } = run.input;
  let status = 'failed', failure, promptRejected;
  try {
    await acp.initialize();
    if (run.stopping) return;
    acp.onUpdate = params => handleUpdate(run, params);
    const params = { cwd, mcpServers: [] };
    const session = previous
      ? await acp.request('session/load', { ...params, sessionId: run.sessionId })
      : await acp.request('session/new', params);
    run.sessionId ??= session?.sessionId;
    if (!run.sessionId) throw new Error('Antigravity CLI 没有返回会话 ID。');
    if (run.stopping) return;
    const loadedConfig = session?.configOptions?.length || session?.models;
    run.config = { ...(loadedConfig ? session : previous?.config), sessionId: run.sessionId };
    await applyConfig(acp, run.config, model, thinkingLevel, Boolean(previous && !loadedConfig));
    if (run.stopping) return;
    const prompt = !previous && systemPrompt ? [textBlock(`子代理角色与约束：\n${systemPrompt}`), textBlock(`本轮任务：\n${task}`)] : [textBlock(task)];
    run.acceptUpdates = run.prompting = true;
    run.startedPrompt = true;
    run.resolveReady();
    const response = await acp.request('session/prompt', { sessionId: run.sessionId, prompt }, 0);
    recordPromptUsage(run, response?.usage);
    run.prompting = false;
    await Promise.allSettled(run.guides);
    const reason = response?.stopReason === 'cancelled' ? run.guideReason ?? 'cancelled' : response?.stopReason;
    if (run.stopping) status = 'stopped';
    else if (accountDisabled(run.text)) failure = disabled();
    else if (reason === 'cancelled') status = 'stopped';
    else if (reason !== 'end_turn') failure = { error: `Antigravity CLI 未完成任务（${reason || '未报告结束原因'}）。` };
    else if (!run.text.trim() && ![...run.tools.values()].some(tool => tool.status === 'success')) failure = { error: 'Antigravity CLI 结束了任务，但没有返回内容或完成工具操作。' };
    else status = 'completed';
  } catch (cause) {
    failure = accountDisabled(run.text) ? disabled() : describe(cause);
    // 只接受 ACP 鉴权前置条件的错误码，不从模型文本或普通失败推断未开工。
    promptRejected = cause?.code === -32000 && !run.hasPromptActivity;
  } finally {
    run.prompting = run.acceptUpdates = false;
    run.resolveReady();
    if (run.sessionId) await acp.request('session/close', { sessionId: run.sessionId }, 2000).catch(() => {});
    close(acp);
    clearTimeout(run.stopTimer);
    for (const tool of run.tools.values()) {
      if (tool.status === 'running') run.events.push({ ...tool, status: 'error', result: run.stopping ? '任务已停止。' : 'CLI 未报告工具结束状态。' });
    }
    run.status = run.stopping ? 'stopped' : status;
    if (run.status === 'failed') {
      run.failure = { ...failure, ...(!run.startedPrompt || promptRejected ? { canFallbackBeforeStart: true } : {}) };
    }
    if (run.failure?.errorCode !== 'ACCOUNT_DISABLED') run.result = run.text.length > 131_072 ? `${run.text.slice(0, 131_072)}…（内容已截断）` : run.text || undefined;
    delete run.text;
    delete run.tools;
    const finished = [...runs.values()].filter(item => item.status !== 'running');
    for (const oldest of finished.slice(0, Math.max(0, finished.length - 100))) runs.delete(oldest.id);
  }
}

function poll(run, cursor) {
  if (cursor > run.events.length) throw new Error('任务游标超出事件范围。');
  const events = [];
  let size = 0;
  while (cursor < run.events.length) {
    const event = run.events[cursor];
    size += JSON.stringify(event).length;
    if (events.length && size > 192 * 1024) break;
    events.push(event);
    cursor++;
  }
  if (cursor < run.events.length || run.status === 'running') return { events, cursor, status: 'running' };
  return { events, cursor, status: run.status, result: run.result, usage: run.usage, ...run.failure };
}

function stop(run) {
  if (run.status !== 'running' || run.stopping) return;
  run.stopping = true;
  if (run.prompting || run.guides.size) {
    run.acp.send({ method: 'session/cancel', params: { sessionId: run.sessionId } });
    run.stopTimer = setTimeout(() => close(run.acp), 5000);
  } else close(run.acp);
}

async function guide(run, text) {
  const deadline = Date.now() + 90_000;
  await run.ready;
  if (run.status !== 'running' || run.stopping || !run.prompting) throw new Error('子代理当前没有可追加指导的运行轮次。');
  run.hasPromptActivity = true;
  const pending = run.acp.request('session/prompt', { sessionId: run.sessionId, prompt: [textBlock(text)] }, Math.max(1, deadline - Date.now()))
    .then(response => {
      recordPromptUsage(run, response?.usage);
      if (response?.stopReason !== 'cancelled') run.guideReason = response?.stopReason;
    });
  run.guides.add(pending);
  try { await pending; }
  finally { run.guides.delete(pending); }
  return {};
}

function validate(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('MCP 工具参数必须是对象。');
  for (const [key, value] of Object.entries(args)) {
    const field = tool.inputSchema.properties[key];
    if (!Object.hasOwn(tool.inputSchema.properties, key) || (field.type === 'integer' ? !Number.isSafeInteger(value) || value < 0 : typeof value !== 'string' || (field.minLength && !value.trim()))) {
      throw new Error(`MCP 参数 ${key} 无效。`);
    }
  }
  for (const key of tool.inputSchema.required) if (!Object.hasOwn(args, key)) throw new Error(`缺少 MCP 参数 ${key}。`);
}

async function call(name, args) {
  const tool = tools.find(item => item.name === name);
  if (!tool) throw new Error(`未知 MCP 工具：${name}`);
  validate(tool, args);
  if (name === 'list_models') {
    const cwd = homedir();
    const acp = launch(selectContext(), cwd);
    try { return { models: await listModels(acp, cwd) }; }
    finally { close(acp); }
  }
  if (name === 'start') {
    if (!isAbsolute(args.cwd)) throw new Error('工作目录必须是本机绝对路径。');
    return enqueue(args, await readSettings(args.model));
  }
  const run = runs.get(args.runId);
  if (!run) throw new Error('Antigravity 任务不存在，或 MCP 服务已重新启动。');
  if (name === 'poll') return poll(run, args.cursor);
  if (name === 'guide') return guide(run, args.instruction);
  if (name === 'stop') { stop(run); return {}; }
  const settings = await readSettings(run.input.model);
  if (!['completed', 'failed'].includes(run.status) || !run.startedPrompt || run.resumed || run.failure?.errorCode === 'ACCOUNT_DISABLED') {
    throw new Error('此 Antigravity 会话已继续，或没有可恢复的上下文。');
  }
  const next = enqueue({ ...run.input, task: args.instruction }, settings, run);
  run.resumed = true;
  return next;
}

const send = message => { if (!closing) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
const content = data => ({ content: [textBlock(JSON.stringify(data))] });
const lines = createInterface({ input: process.stdin });
lines.on('line', async line => {
  let message;
  try { message = JSON.parse(line); }
  catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  if (message?.id == null || closing) return;
  const { id, method, params } = message;
  if (method === 'initialize') {
    const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
    const version = params?.protocolVersion;
    send({ id, result: { protocolVersion: supported.includes(version) ? version : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'antigravity-cli-subagent', version: require('./manifest.json').version } } });
  } else if (method === 'ping') send({ id, result: {} });
  else if (method === 'tools/list') send({ id, result: { tools } });
  else if (method === 'tools/call') {
    try { send({ id, result: content(await call(params?.name, params?.arguments ?? {})) }); }
    catch (error) { send({ id, result: { ...content(describe(error)), isError: true } }); }
  } else send({ id, error: { code: -32601, message: 'Method not found' } });
});

function shutdown() {
  if (closing) return;
  closing = true;
  lines.close();
  process.stdin.destroy();
  for (const run of runs.values()) clearTimeout(run.stopTimer);
  for (const acp of children) close(acp);
}

lines.on('close', shutdown);
process.stdout.on('error', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
