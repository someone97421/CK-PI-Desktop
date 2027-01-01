import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// ESM 不查 NODE_PATH。仅当项目没有声明对应包时，交回 Node 按原 import 条件解析，
// 不在用户项目内创建 node_modules，也不把项目自己的缺失子路径替换为公共版本。
const roots = ['/data/env/node/lib', `/opt/ck-shared/releases/${process.env.CK_SHARED_RELEASE}/node`];
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url || !/^(?:@[^/]+\/)?[\w~-]/.test(specifier) || specifier.includes(':')) throw error;
      const name = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
      for (const root of roots) {
        if (existsSync(`${root}/node_modules/${name}`)) {
          return next(specifier, { ...context, parentURL: pathToFileURL(`${root}/index.mjs`).href });
        }
      }
      throw error;
    }
  },
});
