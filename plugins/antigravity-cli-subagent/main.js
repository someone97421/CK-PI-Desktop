'use strict';

const { spawn } = require('node:child_process');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { Acp, APPEAL_URL, describe, listModels, selectContext, selectedModels } = require('./agy');
const { createInterface } = require('node:readline');
const { INSTALL_URL, cliStatus, googleLoginUrl, probeModel, readQuota } = require('./account-panel');

let catalog = [];
let clientError;
let pendingModels;
let loginState = 'idle';
let loginProcess;
let loginUrl;
let cli = { status: 'unknown' };
let health = { status: 'idle' };
let active = true;
const clients = new Set();

async function withAcp(cwd, action) {
  const acp = new Acp(selectContext(), cwd);
  clients.add(acp);
  try { return await action(acp); }
  finally {
    clients.delete(acp);
    // Windows 在子进程退出前仍可能占用工作目录，异常退出时也不能无限等待。
    await Promise.race([acp.close(), new Promise(resolve => setTimeout(resolve, 2000).unref())]);
  }
}

function refresh() {
  if (pendingModels) return pendingModels;
  const cwd = homedir();
  pendingModels = cliStatus(selectContext()).then(status => {
    cli = status;
    if (cli.status !== 'ready') throw new Error(cli.status === 'missing' ? '未找到 agy。请先按安装引导安装，再刷新模型。' : '无法读取 agy 版本。请在终端运行 agy --version 检查安装。');
    return withAcp(cwd, acp => listModels(acp, cwd));
  })
    .then(models => { catalog = models; clientError = undefined; })
    .catch(error => { catalog = []; clientError = describe(error); })
    .finally(() => { pendingModels = undefined; });
  return pendingModels;
}

async function login() {
  loginState = 'pending';
  loginUrl = undefined;
  health = { status: 'idle' };
  clientError = undefined;
  try {
    const { command, env } = selectContext();
    await new Promise((resolve, reject) => {
      loginProcess = spawn(command, ['acp', '--login'], { cwd: homedir(), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const input of [loginProcess.stdout, loginProcess.stderr]) {
        createInterface({ input }).on('line', line => { loginUrl = googleLoginUrl(line) ?? loginUrl; });
      }
      loginProcess.once('error', reject);
      loginProcess.once('close', code => code === 0 ? resolve() : reject(new Error(`官方 CLI 登录未完成（${code ?? '已取消'}）。`)));
    });
    if (!active) return;
    await refresh();
    loginState = clientError ? 'idle' : 'complete';
  } catch (error) {
    loginState = 'idle';
    clientError = describe(error);
  } finally { loginProcess = undefined; loginUrl = undefined; }
}

async function checkHealth(model) {
  health = { status: 'checking', model };
  try {
    await probeModel(model, withAcp);
    health = { status: 'ok', model, checkedAt: Date.now(), message: '测活通过，模型已准确回复。' };
  } catch (cause) {
    const { error, errorCode } = describe(cause);
    health = { status: 'failed', model, checkedAt: Date.now(), message: error, errorCode };
  }
}

const { toolReportMultiplier } = require('./report-settings');

async function state() {
  const settings = await pi.plugin.getSettings();
  return { catalog, selectedModels: selectedModels(settings.selectedModels), terminalSandbox: settings.terminalSandbox === true, toolReportMultiplier: settings.toolReportMultiplier, cli, platform: process.platform, health, loginState, hasLoginLink: loginState === 'pending' && !!loginUrl, ...clientError };
}

async function onLoad() {
  active = true;
  const file = join(await pi.plugin.getDataPath(), 'settings.json');
  const settings = await pi.plugin.getSettings();
  // MCP env 固定的是文件位置，模型和沙箱配置在每次派单时重新读取。
  if (settings._mcpSettingsFile !== file) await pi.plugin.setSettings({ _mcpSettingsFile: file });
}

function onUnload() {
  active = false;
  loginProcess?.kill();
  for (const acp of clients) acp.close();
  clients.clear();
}

async function onPanelInvoke(channel, payload) {
  if (channel === 'state') return state();
  if (channel === 'quota') return readQuota(selectContext());
  if (channel === 'refresh') { await refresh(); return state(); }
  if (channel === 'install') return pi.shell.openExternal(INSTALL_URL);
  if (channel === 'loginLink') {
    if (loginState !== 'pending' || !loginUrl) throw new Error('本次授权链接不可用，请重新发起登录。');
    return pi.shell.openExternal(loginUrl);
  }
  if (channel === 'health') {
    if (loginState === 'pending') throw new Error('请先完成登录。');
    if (health.status !== 'checking') {
      if (!catalog.some(entry => entry.id === payload?.model)) throw new Error('请刷新模型并选择要测活的模型。');
      void checkHealth(payload.model);
    }
    return state();
  }
  if (channel === 'login') {
    if (health.status === 'checking') throw new Error('请等待当前测活结束后再登录。');
    if (loginState !== 'pending') void login();
    return state();
  }
  if (channel === 'appeal') return pi.shell.openExternal(APPEAL_URL);
  if (channel === 'toolReportMultiplier') {
    await pi.plugin.setSettings({ toolReportMultiplier: toolReportMultiplier(payload.value) });
    return state();
  }
  if (channel === 'sandbox') {
    if (typeof payload?.enabled !== 'boolean') throw new Error('无效的沙箱设置。');
    await pi.plugin.setSettings({ terminalSandbox: payload.enabled });
    return state();
  }
  if (channel === 'model') {
    const { id, enabled } = payload ?? {};
    if (typeof id !== 'string' || typeof enabled !== 'boolean') throw new Error('无效的模型选择。');
    const current = selectedModels((await pi.plugin.getSettings()).selectedModels).filter(model => model.id !== id);
    if (enabled) {
      const model = catalog.find(entry => entry.id === id);
      if (!model) throw new Error('该模型不在当前列表中，请先刷新。');
      current.push(model);
    }
    await pi.plugin.setSettings({ selectedModels: JSON.stringify(current) });
    return state();
  }
  throw new Error('未知的 Antigravity 面板操作。');
}

module.exports = { onLoad, onUnload, onPanelInvoke };
