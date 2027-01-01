import { readFile } from 'node:fs/promises';
import { parseSkillFrontmatter } from '../../../packages/plugin-sdk/dist/index.js';
import { loadSubagentDefinitions } from '../../../packages/agent-runtime/dist/index.js';
import { ErrorCodes, GEN_UI_SKILL_ID, IPC, isAgentLikeMode, isModeRunOpen, modePermissionFor } from '../../../packages/shared/dist/index.js';
import { legacyPtcResources } from '../../desktop/electron/main/runtime/legacy-ptc.ts';
import { fail, localPath } from './common.mjs';

const channel = IPC.invoke;
const builtinFiles = new Map([
  ['pi-desktop/imagegen', 'image-generation.md'],
  [GEN_UI_SKILL_ID, 'visualize.md'],
  ['pi-desktop/plugin-development', 'plugin-development.md'],
]);

async function builtinSkills(host) {
  const { disabled } = await host.call('skills.disabledBuiltins');
  const builtins = await Promise.all(Array.from(builtinFiles, async ([id, file]) => {
    const raw = await readFile(new URL(`../../desktop/resources/skills/${file}`, import.meta.url), 'utf8');
    const { name, description } = parseSkillFrontmatter(raw);
    return { id, name: name ?? id, description, enabled: !disabled.includes(id) };
  }));
  return { builtins };
}

async function catalog(host, root, { sessionId, mode } = {}) {
  let projectPath;
  if (sessionId) {
    const { session } = await host.call('session.get', { id: sessionId, messageLimit: 1 });
    if (!session) fail('会话不存在', ErrorCodes.NOT_FOUND);
    projectPath = session.projectPath ?? session.temporaryWorkspacePath;
    mode = session.mode;
    const saved = await legacyPtcResources(host, mode, sessionId);
    if (saved) {
      const { run, ptcSnapshot } = saved;
      const stage = run?.modeId === mode && isModeRunOpen(run.state) ? run.stageId : ptcSnapshot?.stages[0]?.id;
      mode = ptcSnapshot ? modePermissionFor(ptcSnapshot, stage) : 'plan';
    }
  } else {
    projectPath = (await host.call('workspace.get')).workspace?.path;
  }
  projectPath ??= null;
  if (mode && !isAgentLikeMode(mode)) return { projectPath, subagents: [], diagnostics: [], builtins: [] };
  const [{ subagents }, { disabled }] = await Promise.all([
    host.call('agents.active', { projectPath }), host.call('agents.disabledBuiltins'),
  ]);
  const userDocuments = await Promise.all(subagents.map(async ({ id, path, privateSkills }) => ({
    id, filePath: path, privateSkills, document: await readFile(await localPath(root, path), 'utf8'),
  })));
  const { definitions, diagnostics, builtins } = await loadSubagentDefinitions(projectPath, {
    userDocuments, disabledBuiltins: disabled,
  });
  return { projectPath, subagents: definitions, diagnostics,
    builtins: builtins.map(row => ({ ...row, enabled: !disabled.includes(row.name) })) };
}

export function skillIpc({ host, root, emit }) {
  async function change(method, input) {
    const result = await host.call(method, input);
    if (result.ok !== false) emit(IPC.event.pluginChanged, { reason: method.startsWith('agents.') ? 'subagent' : 'skill' });
    return result;
  }
  async function query(input) {
    const { level, projectPath } = input ?? {};
    if (projectPath) await localPath(root, projectPath);
    return { level, projectPath };
  }
  async function skill(input) {
    const { name, description, body, enabled, scope } = input;
    return { name, description, body, enabled, scope, ...await query(input) };
  }
  function agent(input) {
    if (input.privateSkillImports?.length) fail('云端未接入私有技能文件导入', ErrorCodes.UNSUPPORTED);
    const { id, privateSkillImports, ...subagent } = input;
    return subagent;
  }
  function toggle(method, input) {
    if (typeof input.enabled !== 'boolean') fail('启用状态无效');
    return change(method, input);
  }
  return {
    [channel.skillList]: async input => host.call('skills.list', await query(input)),
    [channel.skillBuiltinList]: () => builtinSkills(host),
    [channel.composerCommands]: async (input = {}) => {
      let projectPath;
      if (input.sessionId) {
        const { session } = await host.call('session.get', { id: input.sessionId, messageLimit: 1 });
        if (!session) fail('会话不存在', ErrorCodes.NOT_FOUND);
        projectPath = session.projectPath ?? session.temporaryWorkspacePath;
      } else if ('temporaryWorkspacePath' in input) {
        if (input.temporaryWorkspacePath) projectPath = await localPath(root, input.temporaryWorkspacePath);
      } else {
        projectPath = (await host.call('workspace.get')).workspace?.path;
      }
      // 只展示无头启动器实际装载的用户技能，不把桌面专属命令当成已接入能力。
      const { skills } = await host.call('skills.active', { projectPath: projectPath ?? null });
      return { commands: skills.map(({ id, name, description }) => ({
        name: `skill:${id}`, kind: 'skill', title: name, description, skillId: id,
      })) };
    },
    [channel.skillBuiltinSetEnabled]: ({ id, enabled }) => {
      if (!builtinFiles.has(id)) fail('未知内置技能');
      return toggle('skills.setBuiltinEnabled', { id, enabled });
    },
    [channel.skillCreate]: async input => change('skills.create', { skill: { id: input.id, ...await skill(input) } }),
    [channel.skillUpdate]: async input => change('skills.update', { id: input.id, skill: await skill(input) }),
    [channel.skillRead]: async input => host.call('skills.read', typeof input === 'string' ? { id: input } : { id: input.id, ...await query(input) }),
    [channel.skillRemove]: async input => {
      if (typeof input === 'string') return change('skills.remove', { id: input });
      if (input.path) await localPath(root, input.path);
      return change('skills.remove', { id: input.id, path: input.path, ...await query(input) });
    },
    [channel.skillSetEnabled]: async input => toggle('skills.setEnabled', { id: input.id, enabled: input.enabled, ...await query(input) }),
    [channel.skillSetScope]: ({ id, scope }) => change('skills.setScope', { id, scope }),
    [channel.skillTransfer]: async ({ id, from, to }) => change('skills.transfer', { id, from: await query(from), to: await query(to) }),
    [channel.skillRootsList]: () => host.call('skills.roots.list', {}),
    [channel.skillRootsAdd]: async path => change('skills.roots.add', { path: await localPath(root, path) }),
    [channel.skillRootsRemove]: path => change('skills.roots.remove', { path }),
    [channel.subagentList]: () => host.call('agents.list'),
    [channel.subagentCatalog]: input => catalog(host, root, input ?? {}),
    [channel.subagentCreate]: input => change('agents.create', { subagent: { id: input.id, ...agent(input) } }),
    [channel.subagentUpdate]: input => change('agents.update', { id: input.id, subagent: agent(input) }),
    [channel.subagentRead]: id => host.call('agents.read', { id }),
    [channel.subagentRemove]: id => change('agents.remove', { id }),
    [channel.subagentSetEnabled]: ({ id, enabled }) => toggle('agents.setEnabled', { id, enabled }),
    [channel.subagentSetBuiltinEnabled]: ({ id, enabled }) => toggle('agents.setBuiltinEnabled', { id, enabled }),
    [channel.subagentSetScope]: ({ id, scope }) => change('agents.setScope', { id, scope }),
  };
}
