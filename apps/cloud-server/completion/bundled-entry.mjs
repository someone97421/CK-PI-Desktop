import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 仅用于 fork 内置插件的子进程。桌面资源的主入口按 CommonJS 打包，但在源码树内会继承桌面的 type: module。
const bundled = new URL('../../desktop/resources/plugins/', import.meta.url);
const entry = pathToFileURL(join(process.cwd(), 'main.js'));
if (entry.href.startsWith(bundled.href) && !existsSync(join(process.cwd(), 'package.json'))) {
  registerHooks({
    load(url, context, next) {
      return next(url, url === entry.href ? { ...context, format: 'commonjs' } : context);
    },
  });
}
