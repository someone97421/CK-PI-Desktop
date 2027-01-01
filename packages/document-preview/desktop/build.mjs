// 在临时目录重建固定版上游视图，保留原有位置定位适配。不改上游工作区或手改压缩产物。
import { applyPatch, parsePatch } from 'diff';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { findPackageJSON } from 'node:module';

const here = import.meta.dirname;
const repo = resolve(here, '../../..');
const upstream = resolve(process.argv[2], 'views-src');
const fm = resolve(repo, 'apps/desktop/resources/plugins/pi.file-manager');
const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'file-view-'));
const cwd = join(dir, 'views-src');
const src = join(cwd, 'src');
const read = file => readFileSync(file, 'utf8');
cpSync(upstream, cwd, { recursive: true, filter: p => p !== join(upstream, 'node_modules') });
// 共享模块放在 src 外，避免 Tailwind 扫描依赖目录。
symlinkSync(dirname(here), join(cwd, 'preview'), 'junction');
symlinkSync(join(upstream, 'node_modules'), join(cwd, 'node_modules'), 'junction');
for (const patch of parsePatch(read(join(repo, 'patches/file-manager-position-location.patch')))) {
  if (!patch.newFileName.startsWith('b/views-src/src/')) continue;
  const file = join(dir, patch.newFileName.slice(2));
  const text = applyPatch(existsSync(file) ? read(file) : '', patch);
  if (text === false) throw Error(`上游基线不匹配：${file}`);
  writeFileSync(file, text);
}
function adapt(path, edits) {
  const file = join(src, path);
  let text = read(file);
  for (const [before, after] of edits) {
    if (text.split(before).length !== 2) throw Error(`上游源文件锚点不唯一：${path}: ${before}`);
    text = text.replace(before, () => after);
  }
  writeFileSync(file, text);
}
copyFileSync(join(here, 'AssetPreview.tsx'), join(src, 'components/AssetPreview.tsx'));
copyFileSync(join(here, 'range.ts'), join(src, 'lib/range.ts'));
const asset = `import('../components/AssetPreview').Asset`;
adapt('lib/rpc.ts', [['(TextRead | DataRead', `(({ok:true} & ${asset}) | TextRead | DataRead`]]);
adapt('lib/openFile.ts', [
  ['type OpenFileKind = ', 'type OpenFileKind = "asset" | '],
  ['kind: OpenFileKind;', `kind: OpenFileKind; preview?: ${asset}['preview'];`],
  ['if (response.kind === "text") {', `if (response.kind === 'asset') return { ...base, ...empty, kind:'asset', preview:response.preview, mime:response.preview.mime };
  if (response.kind === "text") {`],
]);
adapt('lib/pane.ts', [['type ContentKind =', 'type ContentKind = "asset"'],
  ['if (input.fileKind === "image")', 'if (input.fileKind === "asset") return "asset";\n  if (input.fileKind === "image")']]);
adapt('App.tsx', [
  ['import { EditorPane }', `import { AssetPreview, useReadingMode } from './components/AssetPreview';\nimport { EditorPane }`],
  ['const openEntry = useCallback(', `const reading = useReadingMode(openFile?.path);\n  const openEntry = useCallback(`],
  ['mimeType: entry.mimeType, workspacePath:', 'mimeType: entry.mimeType ?? cached?.file.mime, workspacePath:'],
  ['pdf: "pdfTitle", sqlite:', 'asset: "previewMode", pdf: "pdfTitle", sqlite:'],
  ['<section className="fm-content"', `<section className="fm-content" data-expanded={reading.expanded && documentVisible || undefined}
          style={reading.expanded && documentVisible ? {position:'fixed', inset:'var(--pi-plugin-titlebar-height,0px) 0 0', zIndex:30, background:'var(--surface)'} : undefined}`],
  ['<IconButton small label={t("reload")} onClick={reloadFromDisk}', `<IconButton small label={hostLocale === 'zh' ? (reading.expanded ? '退出全屏' : '全屏') : (reading.expanded ? 'Exit full screen' : 'Full screen')} onClick={reading.toggle}>
                  <path d={reading.expanded ? 'M8 3v5H3m13-5v5h5M8 21v-5H3m13 5v-5h5' : 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6'}/>
                </IconButton>
                <IconButton small label={t("reload")} onClick={reloadFromDisk}`],
  ['<EditorPane file={openFile}', `{documentVisible && openFile?.kind === 'asset' && <AssetPreview key={openFile.loadToken + ':' + hostLocale}
                  root={fileRoot?.path} workspacePath={root?.path} file={openFile} locale={hostLocale} t={t} />}
                <EditorPane file={openFile}`],
  ['position={hostPosition} visible={documentVisible}', `position={hostPosition} visible={documentVisible && openFile?.kind !== 'asset'}`],
]);
const source = `string | import('../../preview/core').PreviewSource`;
adapt('lib/pdf.ts', [
  ['import { getDocument,', `import { pdfRange } from './range';\nimport { getDocument,`],
  ['createPdfSession(src: string,', `createPdfSession(src: ${source},`],
  ['if (!src.startsWith(prefix))', `if (typeof src === 'string' && !src.startsWith(prefix))`],
  ['const data = decodeBase64(src.slice(prefix.length));', `const range = typeof src === 'string' ? undefined : pdfRange(src, () => { onFailure?.(); void destroyTask?.(); });`],
  ['      data,\n      worker,', `      ...(typeof src === 'string' ? {data:decodeBase64(src.slice(prefix.length))} : {range,rangeChunkSize:262144,disableAutoFetch:true,disableStream:true}),\n      worker,`],
  ['disposed = true;', 'disposed = true; range?.abort();'],
]);
adapt('components/PdfView.tsx', [
  ['import { createPdfSession }', `import { pagePosition } from '../lib/range';\nimport { createPdfSession }`],
  ['type Props = { src: string;', `type Props = { src: ${source};`],
  ['let cancelled = false;', 'let cancelled = false; const savedPage = pagePosition(src);'],
  ['if (!cancelled && !failed) setReady(true);', 'if (!cancelled && !failed) { setReady(true); controller?.goToPage(savedPage); }'],
  ['if (!cancelled && !failed) setPage(number);', 'if (!cancelled && !failed) { setPage(number); pagePosition(src, number); }'],
]);
const run = (command, args) => execFileSync(process.execPath, [join(cwd, 'node_modules', command), ...args], { cwd, stdio:'inherit' });
console.log(cwd);
run('typescript/bin/tsc', ['--noEmit']);
run('vite/bin/vite.js', ['build']);
const out = process.argv[3] ? resolve(process.argv[3]) : join(fm, 'views/assets');
mkdirSync(out, { recursive: true });
for (const name of ['index.js','pdfjs-LICENSES.txt']) copyFileSync(join(dir, 'views/assets', name), join(out, name));

// 单文件视图不会复制依赖包附带的授权文件，随构建一并收集。
const notices = new Map();
function include(name, from, files = ['LICENSE']) {
  const path = findPackageJSON(name, from);
  const { version } = JSON.parse(read(path));
  for (const file of files) {
    const text = read(join(dirname(path), file)).replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trimEnd();
    if (!notices.has(text)) notices.set(text, []);
    notices.get(text).push(`${name}@${version} / ${file}`);
  }
  return path;
}
for (const pkg of ['docx-preview', 'exceljs', 'fflate', 'xlsx', 'pdfjs-dist']) include(pkg, import.meta.url);
const ppt = include('@aiden0z/pptx-renderer', import.meta.url, [
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'licenses/mtx-decompressor-MPL-2.0.txt', 'licenses/ECMA-text-copyright-notice.txt',
]);
const charts = include('echarts', ppt, ['LICENSE', 'NOTICE']);
include('zrender', charts);
include('tslib', charts, ['CopyrightNotice.txt', 'LICENSE.txt']);
const zip = include('jszip', ppt, ['LICENSE.markdown']);
include('pako', zip);
include('lie', zip, ['license.md']);
include('setimmediate', zip, ['LICENSE.txt']);
include('readable-stream', zip);
writeFileSync(join(out, 'document-LICENSES.txt'), [...notices].map(([text, names]) =>
  `${names.join('\n')}\n\n${text}\n`).join('\n--------------------\n\n'));
