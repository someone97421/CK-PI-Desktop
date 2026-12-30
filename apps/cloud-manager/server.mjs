import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { platform } from './platform.mjs';
import { gateway } from './gateway.mjs';
import * as engine from './engine.mjs';

const origin = new URL(process.env.CLOUD_ORIGIN);
if (!['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/' || isIP(origin.hostname.replace(/[\[\]]/g, ''))) {
  throw new Error('CLOUD_ORIGIN 应使用管理域名或 localhost，不含路径；实例通过子域名访问');
}
const assets = new Map();
for (const [file, type] of Object.entries({
  'index.html': 'text/html', 'style.css': 'text/css', 'desktop.css': 'text/css', 'app.js': 'text/javascript',
  'logo-dark.png': 'image/png', 'logo-light.png': 'image/png',
})) {
  assets.set('/' + file, { type: type.startsWith('text/') ? `${type}; charset=utf-8` : type,
    content: readFileSync(new URL(`public/${file}`, import.meta.url)) });
}
assets.set('/', assets.get('/index.html'));
const app = await platform('/var/lib/ck-cloud', engine, process.env.CLOUD_ADMIN, process.env.CLOUD_PASSWORD);
for (const item of app.instances) {
  try { await engine.connect(item); } catch (error) { console.error(`实例 ${item.id} 网络接入失败：${error.message}`); }
}
gateway(app, origin, assets).listen(8787, '0.0.0.0', () => console.log(`这是一个助手 · Cloud ${origin.origin}`));
