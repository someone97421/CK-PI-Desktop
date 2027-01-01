import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { ErrorCodes } from '../../../packages/shared/dist/index.js';

export class WebInputError extends Error {}

export function fail(message, errorCode = ErrorCodes.INVALID_ARGUMENT) {
  throw Object.assign(new WebInputError(message), { errorCode });
}

export function required(value, field) {
  if (typeof value !== 'string' || !value.trim()) fail(`缺少 ${field}`);
  return value.trim();
}

// 只解析宿主实例内的本地目录，不能让网页把开发机的目录注册成技能根。
export async function localPath(root, path) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('需要实例内的绝对路径');
  const [base, target] = await Promise.all([realpath(root), realpath(path)]);
  const diff = relative(base, target);
  if (!diff || isAbsolute(diff) || diff === '..' || diff.startsWith(`..${sep}`) ||
      diff === '.cloud-secret' || diff === 'cloud-routes.json') fail('路径不在当前实例的工作目录内');
  return target;
}

export const globalInstructions = dataDir => join(dataDir, '..', '.pi', 'agent', 'AGENTS.md');

export function projectKey(root, path) {
  const key = required(path, 'projectPath');
  return key.startsWith('local-project:') ? key : localPath(root, key);
}
