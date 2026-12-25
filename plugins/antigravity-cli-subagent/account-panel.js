'use strict';

const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { accountDisabled, applyConfig, textBlock } = require('./agy');

const INSTALL_URL = 'https://antigravity.google/docs/getting-started/?tab=cli';
const exec = promisify(execFile);

async function cliStatus({ command, env }) {
  try {
    const { stdout } = await exec(command, ['--version'], { env, timeout: 4000, windowsHide: true });
    return { status: 'ready', version: stdout.trim().slice(0, 100) };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'missing' : 'error' };
  }
}

async function readQuota({ command, env }) {
  let result;
  try {
    const { stdout } = await exec(command, ['usage', '--json'], { env, timeout: 12_000, windowsHide: true });
    result = JSON.parse(stdout);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('未找到 agy，请先安装 CLI。');
    throw new Error('额度读取失败，请确认 CLI 已登录且支持 agy usage --json。');
  }
  const groups = result?.command?.data?.groups;
  if (result?.status !== 'SUCCESS' || !Array.isArray(groups)) throw new Error('CLI 未返回当前账号的额度。');
  return groups.filter(group => typeof group?.name === 'string' && Array.isArray(group.buckets)).map(group => ({
    name: group.name,
    buckets: group.buckets.filter(b => typeof b?.window === 'string').map(b => ({
      window: b.window, remaining: Number.isFinite(b.remaining_fraction) && b.remaining_fraction >= 0 && b.remaining_fraction <= 1 ? b.remaining_fraction : null,
      resetAt: typeof b.reset_time === 'string' && Number.isFinite(Date.parse(b.reset_time)) ? b.reset_time : null,
    })),
  })).filter(group => group.buckets.length);
}

// 登录子进程可能同时输出文档链接；只保留本次 Google 授权地址，不记录日志。
function googleLoginUrl(line) {
  const clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const match of clean.matchAll(/https:\/\/[^\s<>"']+/g)) {
    try {
      const u = new URL(match[0]);
      if (u.origin === 'https://accounts.google.com' && !u.username && !u.password && u.searchParams.has('client_id')) return u.href;
    } catch { /* CLI 也会输出非链接文字。 */ }
  }
}

async function probeModel(model, withAcp) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-agy-health-'));
  try {
    return await withAcp(cwd, async acp => {
      await acp.initialize();
      const session = await acp.request('session/new', { cwd, mcpServers: [] });
      const sessionId = session.sessionId;
      try {
        await applyConfig(acp, session, model);
        const marker = `OK-${randomBytes(6).toString('hex')}`;
        let reply = '', usedTool = false;
        acp.onUpdate = event => {
          if (event?.sessionId !== sessionId) return;
          const u = event.update;
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') reply += u.content.text;
          if (u?.sessionUpdate === 'tool_call') usedTool = true;
        };
        const res = await acp.request('session/prompt', { sessionId, prompt: [textBlock(`Do not use tools. Reply only with this exact text: ${marker}`)] }, 45_000);
        if (accountDisabled(reply)) throw new Error(reply);
        if (res?.stopReason !== 'end_turn' || usedTool || reply.trim() !== marker) throw new Error('未收到预期的测活回复，不能确认该模型可用。');
      } finally {
        await acp.request('session/close', { sessionId }, 2000).catch(() => {});
      }
    });
  } finally {
    try {
      await rm(cwd, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    } catch (error) {
      console.warn('Antigravity CLI 测活临时目录清理失败：', error.message);
    }
  }
}

module.exports = { INSTALL_URL, cliStatus, googleLoginUrl, probeModel, readQuota };
