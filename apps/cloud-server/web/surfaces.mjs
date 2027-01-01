import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { resolveRealPathForCreateWithinRoot } from '../../../packages/host-runtime/dist/index.js';
import { IPC } from '../../../packages/shared/dist/index.js';
import { fail, globalInstructions, localPath, projectKey, required } from './common.mjs';

const channel = IPC.invoke;

export function surfaceIpc({ host, root }) {
  async function directory(path) {
    const target = await localPath(root, path);
    if (!(await stat(target)).isDirectory()) fail('项目路径必须是目录');
    return target;
  }

  async function project({ name, folders }) {
    if (!Array.isArray(folders) || !folders.length) fail('请选择项目目录');
    return { name: required(name, 'name'), folders: [...new Set(await Promise.all(folders.map(directory)))] };
  }

  async function instructions(scope, projectPath) {
    let path;
    if (scope === 'project') {
      const folder = await directory(projectPath);
      const { projects } = await host.call('projects.list');
      if (!projects.some(row => row.path === folder)) fail('项目不存在');
      path = join(folder, 'AGENTS.md');
    } else if (scope === 'global') {
      path = globalInstructions(join(root, 'home', '.pi-desktop'));
    } else fail('指令范围无效');
    const target = await resolveRealPathForCreateWithinRoot(root, relative(root, path));
    if (!target || target !== path) fail('指令文件不在原目录内');
    try { return { scope, path, content: await readFile(path, 'utf8'), exists: true }; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { scope, path, content: '', exists: false };
    }
  }

  return {
    [channel.agentInstructionsGet]: async ({ projectPath } = {}) => ({
      global: await instructions('global'),
      ...(projectPath !== undefined && { project: await instructions('project', projectPath) }),
    }),
    [channel.agentInstructionsSave]: async ({ scope, projectPath, content }) => {
      if (typeof content !== 'string') fail('指令内容无效');
      const file = await instructions(scope, projectPath);
      await mkdir(dirname(file.path), { recursive: true });
      await writeFile(file.path, content, 'utf8');
      return { file: { ...file, content, exists: true } };
    },
    [channel.projectGroupCreate]: async input => host.call('project.group.create', await project(input)),
    [channel.projectGroupUpdate]: async input => {
      const { groupId, primary, instructions } = input;
      const data = await project(input);
      const path = primary ? await directory(primary) : undefined;
      if (path && !data.folders.includes(path)) fail('主目录必须属于项目');
      return host.call('project.group.update', { ...data, groupId: required(groupId, 'groupId'), primary: path, instructions });
    },
    [channel.projectGroupRename]: ({ groupId, name }) => host.call('project.group.rename', { groupId, name: required(name, 'name') }),
    [channel.projectGroupInstructionsGet]: ({ groupId }) => host.call('project.group.instructions.get', { groupId }),
    [channel.projectGroupInstructionsSave]: ({ groupId, content }) => host.call('project.group.instructions.set', { groupId, content }),
    [channel.projectGroupMemoryGet]: ({ groupId }) => host.call('project.group.memory.get', { groupId }),
    [channel.projectGroupMemorySave]: ({ groupId, entries }) => host.call('project.group.memory.set', { groupId, entries }),
    [channel.projectMemoryGet]: async ({ projectPath }) => host.call('project.memory.get', { path: await projectKey(root, projectPath) }),
    [channel.projectMemorySave]: async ({ projectPath, entries }) => host.call('project.memory.set', { path: await projectKey(root, projectPath), entries }),
    [channel.projectRemove]: async ({ path, deleteGroup }) => {
      // 仅移除 Host 记录，磁盘目录可能已经移走。
      const result = await host.call('projects.remove', { path: required(path, 'path'), deleteGroup: deleteGroup === true });
      if (result.removed) {
        const { workspace } = await host.call('workspace.get');
        if (workspace && result.removedPaths.includes(workspace.projectKey ?? workspace.path)) await host.call('workspace.clear');
      }
      return result;
    },
  };
}
