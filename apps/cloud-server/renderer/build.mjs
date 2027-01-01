import { resolve } from 'node:path';
import { build, loadConfigFromFile } from 'vite';

// 使用同一份 Renderer 配置，只替换宿主入口；不修改桌面源码或桌面产物。
const root = resolve(import.meta.dirname, '../../desktop');
const fromHere = file => resolve(import.meta.dirname, file);
const files = fromHere('../../../docker/agent/cloud-overlay/files/ui');
const { config: { renderer } } = await loadConfigFromFile({ command: 'build', mode: 'production' }, resolve(root, 'electron.vite.config.ts'));
const outDir = process.argv[2];
if (!outDir) throw new Error('请指定 Cloud Renderer 输出目录');
await build({
  ...renderer, configFile: false, root, base: './', logLevel: 'error',
  plugins: [{
    name: 'cloud-host', enforce: 'pre',
    resolveId(id, importer) {
      if (importer === resolve(root, 'src/main.tsx') && id === './lib/web-preload-bridge') return fromHere('bridge.ts');
      if (importer === resolve(root, 'src/components/Sidebar.tsx') && id === './RemoteAccessButton') return fromHere('controls.tsx');
      if (importer?.startsWith(resolve(root, 'src') + '/')) {
        if (id.endsWith('/lib/settings-search')) return fromHere('settings.ts');
        if (id.endsWith('/pages/SystemSettings') || id.endsWith('/AppearanceMediaSection')) return fromHere('controls.tsx');
        if (id.endsWith('/lib/appearance-media') || id.endsWith('/experts/experts-sync') ||
            id.endsWith('/StartupAnimationRows') ||
            id.endsWith('/UpdateBanner') || id.endsWith('/TemporaryWorkspacePicker') ||
            id.endsWith('/worktree/WorktreeSidebarParts')) return fromHere('capabilities.ts');
      }
      if (importer === resolve(files, 'panel.tsx')) {
        if (id === '../../components/ui') return this.resolve('@renderer/components/ui', importer);
        if (id === '../blocking-overlay') return this.resolve('@renderer/lib/blocking-overlay', importer);
      }
    },
  }, ...renderer.plugins],
  resolve: { alias: { ...renderer.resolve.alias, '@renderer': resolve(root, 'src') } },
  build: { ...renderer.build, target: 'esnext', outDir: resolve(outDir), emptyOutDir: false,
    rollupOptions: { input: resolve(root, 'index.html') } },
});
