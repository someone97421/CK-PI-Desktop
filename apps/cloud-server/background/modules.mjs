import { registerHooks } from 'node:module';

// 无头镜像不安装桌面依赖。只为这组纯 TS 模块解析工作区包和省略的扩展名。
const root = new URL('../../desktop/electron/main/runtime/', import.meta.url);
const ipc = new URL('../ipc/background-tasks-ipc.ts', root);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL === ipc.href || context.parentURL?.startsWith(root.href)) {
      if (id.startsWith('./') && !id.endsWith('.ts')) return next(`${id}.ts`, context);
      if (id === '@pi-desktop/shared' || id === '@pi-desktop/i18n') {
        return next(new URL(`../../../packages/${id.split('/')[1]}/dist/index.js`, import.meta.url).href, context);
      }
    }
    return next(id, context);
  },
});
export let registerBackgroundTasksIpc;
export let createAsyncContinuationServices, backgroundBatchCompletionMessage, subagentBatchKey, handoff;
try {
  ({ registerBackgroundTasksIpc } = await import(ipc));
  ({ createAsyncContinuationServices } = await import(new URL('subagent-continuations.ts', root)));
  ({ backgroundBatchCompletionMessage, subagentBatchKey } = await import(new URL('background-continuations.ts', root)));
  handoff = await import(new URL('subagent-handoff.ts', root));
} finally { hooks.deregister(); }
