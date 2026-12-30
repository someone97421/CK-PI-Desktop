// 构建时复用桌面版的默认调色板和 UI Kit，不向管理镜像安装桌面运行时。
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@pi-desktop/shared') return next('./appearance.ts', context);
    if (specifier === './font-size.js') return next('./font-size.ts', context);
    return next(specifier, context);
  },
});
const { resolveAppearance } = await import('./appearance-palette.ts');
const colors = mode => {
  const { tokens } = resolveAppearance({ theme: mode }, mode);
  return `:root[data-theme="${mode}"] {${Object.entries(tokens).map(([key, value]) => `${key}:${value};`).join('')}}`;
};
// 管理端是原生 CSS，不经过 Tailwind，直接在根元素上声明同一套字号和圆角。
const tokens = readFileSync('tokens.css', 'utf8').replace('@theme {', ':root {');
writeFileSync('desktop.css', [tokens, colors('dark'), colors('light'), readFileSync('ui-kit.css', 'utf8')].join('\n'));
