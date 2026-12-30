import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ProjectGroupRecord } from '@pi-desktop/shared';
import type { HostProcess } from './host-process';

// 显示名不等同于路径。始终在选定父目录下创建一级目录，不解释名称中的路径片段。
export async function createCloudProject(host: HostProcess, name: string, parent: unknown) {
  if (!name || typeof parent !== 'string' || !isAbsolute(parent)) throw new Error('请填写项目名称并选择保存位置');
  const root = await realpath(parent);
  const leaf = name.replace(/[\\/\x00-\x1f]/g, '_').replace(/^\.{1,2}$/, '_');
  for (let n = 0; ; n++) {
    const path = join(root, n ? `${leaf} (${n})` : leaf);
    try { await mkdir(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    const created = await lstat(path);
    try {
      return await host.call('project.group.create', { name, folders: [path] });
    } catch (error) {
      // RPC 失败不代表未落库。仅在确认未被注册、仍是原目录且为空时回收。
      try {
        const { groups } = await host.call<{ groups: ProjectGroupRecord[] }>('project.groups.list');
        const current = await lstat(path);
        if (current.dev === created.dev && current.ino === created.ino &&
            !groups.some(group => group.roots.some(folder => folder.path === path))) await rmdir(path);
      } catch (cleanup) {
        const code = (cleanup as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') console.warn('[cloud] 无法确认项目目录是否可回收', code);
      }
      throw error;
    }
  }
}
