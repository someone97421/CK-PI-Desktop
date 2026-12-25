'use strict';

const { spawn } = require('node:child_process');
const { homedir } = require('node:os');
const { delimiter, join } = require('node:path');
const { createInterface } = require('node:readline');

const APPEAL_URL = 'https://antigravity.google.com/appeal';
const ACCOUNT_DISABLED = `当前账号的 Antigravity 服务已停用。申诉：${APPEAL_URL}`;
const AUTH_REQUIRED = '请先通过 Antigravity CLI 登录 Google 账号。';

function accountDisabled(value) {
  return /this service has been disabled in this account for violation of terms of service/i.test(value.replace(/\s+/g, ' '));
}

function describe(error) {
  const message = error.message || String(error);
  if (accountDisabled(message)) return { error: ACCOUNT_DISABLED, errorCode: 'ACCOUNT_DISABLED' };
  if (error.code === -32000 || /authentication required/i.test(message)) return { error: AUTH_REQUIRED, errorCode: 'AUTH_REQUIRED' };
  if (error.code === 'ENOENT') return { error: '找不到 agy 或工作目录。请安装官方 Antigravity CLI 并确认 PATH 和工作目录。' };
  return { error: message.slice(0, 1200) };
}

function selectContext() {
  const env = { ...process.env };
  delete env.PI_AGY_SETTINGS_FILE;
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  env[pathKey] = [env[pathKey], join(homedir(), '.local', 'bin'), ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])].filter(Boolean).join(delimiter);
  return { account: 'local', command: 'agy', env };
}

function selectedModels(value) {
  let models;
  try { models = JSON.parse(value); } catch { return []; }
  if (!Array.isArray(models)) return [];
  return [...new Map(models.flatMap(model =>
    typeof model?.id === 'string' && model.id && typeof model.name === 'string' && model.name
      ? [[model.id, { id: model.id, name: model.name }]] : [],
  )).values()];
}

const textBlock = text => ({ type: 'text', text });

class Acp {
  constructor(context, cwd, { sandbox = false, autoApprove = false } = {}) {
    this.autoApprove = autoApprove;
    this.pending = new Map();
    this.nextId = 0;
    this.detached = process.platform !== 'win32';
    const args = ['acp', '--stdio', '--include-default-customizations=false'];
    if (sandbox) args.push('--sandbox');
    if (autoApprove) args.push('--dangerously-skip-permissions');
    this.child = spawn(context.command, args, { cwd, env: context.env, detached: this.detached, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.childClosed = new Promise(resolve => this.child.once('close', resolve));
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => this.receive(line));
    this.child.stderr.resume();
    this.child.stdin.on('error', error => this.disconnect(error));
    this.child.on('error', error => this.disconnect(error));
    this.child.once('exit', (code, signal) => { this.exitReason = `Antigravity CLI 已退出（${code ?? signal}）。`; });
    this.lines.once('close', () => this.disconnect(new Error(this.exitReason || 'Antigravity CLI 已断开。')));
  }

  send(message) {
    if (!this.failure) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  request(method, params, timeoutMs = 15_000) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = timeoutMs ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Antigravity CLI 请求超时（${method}）。`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || this.failure) return;
    const { id, method, params, result, error } = message;
    if (method === 'session/update') {
      this.onUpdate?.(params);
    } else if (method && id != null) {
      if (method === 'session/request_permission') {
        const option = this.autoApprove && params?.options?.find(item => item.kind === 'allow_once');
        this.send({ id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
      } else {
        this.send({ id, error: { code: -32601, message: 'Unsupported ACP client method' } });
      }
    } else if (!method) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (error) pending.reject(Object.assign(new Error(error.message), { code: error.code }));
      else pending.resolve(result);
    }
  }

  disconnect(error) {
    if (this.failure) return;
    this.failure = error;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  async initialize(timeoutMs) {
    const response = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'PI Desktop Antigravity Subagent', version: require('./manifest.json').version },
    }, timeoutMs);
    if (response?.protocolVersion !== 1) throw new Error('当前 Antigravity CLI 的 ACP 协议版本不受支持。');
    return response;
  }

  close() {
    if (this.closed) return this.childClosed;
    this.closed = true;
    this.disconnect(new Error('Antigravity CLI 连接已关闭。'));
    this.lines.close();
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    const signal = name => {
      if (this.detached && this.child.pid) {
        try { process.kill(-this.child.pid, name); return; } catch { /* 进程组已结束。 */ }
      }
      this.child.kill(name);
    };
    signal('SIGTERM');
    if (this.detached && this.child.pid) setTimeout(() => signal('SIGKILL'), 750);
    return this.childClosed;
  }
}

function options(config) {
  return (config?.options ?? []).flatMap(item => Array.isArray(item.options) ? item.options : [item]);
}

function modelsOf(session) {
  const catalog = options(session.configOptions?.find(item => item.id === 'model' || item.category === 'model'));
  const entries = catalog.length
    ? catalog.map(({ value, name }) => ({ id: value, name: name || value }))
    : (session.models?.availableModels ?? []).map(({ modelId, name }) => ({ id: modelId, name: name || modelId }));
  return entries.filter(({ id }) => typeof id === 'string' && id);
}

async function listModels(acp, cwd) {
  await acp.initialize(10_000);
  const session = await acp.request('session/new', { cwd, mcpServers: [] }, 12_000);
  try { return modelsOf(session); }
  finally { await acp.request('session/close', { sessionId: session.sessionId }, 2000).catch(() => {}); }
}

async function applyConfig(acp, session, model, thinkingLevel, force = false) {
  let configOptions = session.configOptions ?? [];
  const setConfig = async (config, value) => {
    if (!force && config.currentValue === value) return;
    const response = await acp.request('session/set_config_option', { sessionId: session.sessionId, configId: config.id, value });
    configOptions = response?.configOptions ?? configOptions;
  };
  const modelConfig = configOptions.find(item => item.id === 'model' || item.category === 'model');
  if (modelConfig && options(modelConfig).some(item => item.value === model)) await setConfig(modelConfig, model);
  else if (!modelConfig && session.models?.availableModels?.some(item => item.modelId === model)) {
    if (force || session.models.currentModelId !== model) await acp.request('session/set_model', { sessionId: session.sessionId, modelId: model });
  } else throw new Error(`本机 Antigravity CLI 不提供模型 ${model}。请在插件面板刷新。`);
  if (thinkingLevel && thinkingLevel !== 'default') {
    const thought = configOptions.find(item => item.id === 'thought_level' || item.category === 'thought_level');
    const levels = options(thought).map(item => item.value);
    if (levels.includes(thinkingLevel)) await setConfig(thought, thinkingLevel);
    else throw new Error(`模型 ${model} 不支持推理强度 ${thinkingLevel}。${levels.length ? ` 可选：${levels.join('、')}。` : ''}`);
  }
  const mode = configOptions.find(item => item.id === 'mode' || item.category === 'mode');
  if (options(mode).some(item => item.value === 'default')) await setConfig(mode, 'default');
}

module.exports = { Acp, APPEAL_URL, ACCOUNT_DISABLED, accountDisabled, applyConfig, describe, listModels, selectContext, selectedModels, textBlock };
