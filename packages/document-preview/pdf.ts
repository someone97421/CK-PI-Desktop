import { position } from './position';
import { getDocument, PDFDataRangeTransport, PDFWorker, TextLayer, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker';

interface PdfSource {
  name: string;
  key: string;
  size: number;
  zh: boolean;
  read: (start: number, end: number, signal: AbortSignal) => Promise<Uint8Array>;
}

const css = `
.ck-pdf { display:flex; flex-direction:column; height:100%; overflow:hidden; background:var(--dp-bg); color:var(--dp-fg); font:13px/1.4 system-ui,sans-serif }
.ck-pdf-bar { display:flex; flex-wrap:wrap; gap:5px; align-items:center; padding:6px 8px; border-bottom:1px solid var(--dp-line) }
.ck-pdf-bar button,.ck-pdf-bar input { box-sizing:border-box; height:28px; padding:3px 6px; font:inherit; color:inherit; background:transparent; border:1px solid var(--dp-line); border-radius:5px }
.ck-pdf-bar button { cursor:pointer; min-width:28px }
.ck-pdf-bar button:disabled { opacity:.45; cursor:default }
.ck-pdf-bar button:hover:not(:disabled),.ck-pdf-bar button[aria-pressed=true] { color:var(--dp-accent); border-color:var(--dp-accent) }
.ck-pdf-bar span { white-space:nowrap; font-variant-numeric:tabular-nums; color:var(--dp-muted); margin-right:6px }
.ck-pdf-bar input { width:4.5em; text-align:center; user-select:text }
.ck-pdf-bar input[type=search] { width:9em; text-align:start }
.ck-pdf-scroll { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; overflow-anchor:none; scrollbar-gutter:stable; padding:12px; background:color-mix(in srgb,var(--dp-fg) 7%,var(--dp-bg)) }
.ck-pdf-page { margin:auto; position:relative; background:white; overflow:hidden; color-scheme:light; direction:ltr }
.ck-pdf-page canvas { display:block; width:100%; height:100% }
.ck-pdf-text { position:absolute; inset:0; line-height:1; letter-spacing:normal; word-spacing:normal; text-align:initial; transform-origin:0 0; -webkit-text-size-adjust:none; forced-color-adjust:none; user-select:text; --scale-round-x:1px; --scale-round-y:1px }
.ck-pdf-text[data-main-rotation="90"] { transform:rotate(90deg) translateY(-100%) }
.ck-pdf-text[data-main-rotation="180"] { transform:rotate(180deg) translate(-100%,-100%) }
.ck-pdf-text[data-main-rotation="270"] { transform:rotate(270deg) translateX(-100%) }
.ck-pdf-text :is(span,br) { position:absolute; white-space:pre; cursor:text; color:transparent; user-select:text; transform-origin:0 0; font-size:calc(var(--total-scale-factor) * var(--min-font-size) * var(--font-height)); transform:rotate(var(--rotate,0deg)) scaleX(var(--scale-x,1)) scale(calc(1 / var(--min-font-size))) }
.ck-pdf-text mark { color:transparent; background:#ffb00088; user-select:text }
.ck-pdf-text ::selection { background:#308aff55; color:transparent }
`;

export async function renderPdf(el: HTMLElement, source: PdfSource, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const root = document.createElement('div');
  root.className = 'ck-pdf';
  root.textContent = source.zh ? '正在加载 PDF…' : 'Loading PDF…';
  el.replaceChildren(root);
  const session = new AbortController();
  const stopped = new Promise<void>(resolve => session.signal.addEventListener('abort', () => resolve(), { once: true }));
  signal.addEventListener('abort', () => {
    session.abort();
    root.remove();
  }, { once: true });

  function fail(error: unknown) {
    if (session.signal.aborted) return;
    session.abort();
    const reason = error instanceof Error ? error.message : String(error);
    root.textContent = `${source.zh ? 'PDF 预览失败' : 'PDF preview failed'}: ${reason}`;
  }

  // PDF.js 的区间回调没有 reject 通道，读取失败时必须结束整个加载任务。
  class RangeTransport extends PDFDataRangeTransport {
    override async requestDataRange(start: number, end: number) {
      try {
        const bytes = await source.read(start, end, session.signal);
        if (session.signal.aborted) return;
        if (bytes.length !== end - start) throw new Error(source.zh ? 'PDF 分段数据不完整' : 'Incomplete PDF range');
        this.onDataRange(start, bytes);
      } catch (error) { fail(error); }
    }
  }

  async function open() {
    const port = new PdfWorker();
    port.onerror = event => {
      // 模块加载失败时不会收到 PDF.js 的销毁应答。
      port.terminate();
      fail(new Error(event.message || (source.zh ? 'PDF 工作线程启动失败' : 'PDF worker failed')));
    };
    const worker = PDFWorker.create({ port });
    const task = getDocument({
      worker, range: new RangeTransport(source.size, null), rangeChunkSize: 256 * 1024,
      disableStream: true, disableAutoFetch: true, useWorkerFetch: false, useWasm: false,
    });
    session.signal.addEventListener('abort', () => {
      void task.destroy().catch(console.error).finally(() => {
        worker.destroy();
        port.terminate();
      });
    }, { once: true });
    const doc = await task.promise;
    if (!session.signal.aborted) await reader(root, doc, source, session.signal, fail);
  }
  await Promise.race([open().catch(fail), stopped]);
}

type Content = Awaited<ReturnType<PDFPageProxy['getTextContent']>>;

// 保留文本项边界，跨字体、跨行匹配后可映射回 TextLayer 的透明文字。
function indexText(content: Content) {
  const starts: number[] = [];
  let text = '';
  for (const item of content.items) {
    if (!('str' in item)) continue;
    starts.push(text.length);
    text += item.str + (item.hasEOL ? '\n' : '');
  }
  return { text, starts };
}

async function reader(root: HTMLElement, doc: PDFDocumentProxy, { key, zh }: PdfSource, signal: AbortSignal, fail: (e: unknown) => void) {
  root.replaceChildren();
  function add<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className = '') {
    const node = document.createElement(tag);
    node.className = className;
    parent.append(node);
    return node;
  }
  add(root, 'style').textContent = css;
  const bar = add(root, 'div', 'ck-pdf-bar');
  const scroll = add(root, 'div', 'ck-pdf-scroll');
  const paper = add(scroll, 'div', 'ck-pdf-page');
  function button(label: string, title: string, action: () => void) {
    const b = add(bar, 'button');
    b.type = 'button';
    b.textContent = label;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = action;
    return b;
  }

  const saved = position(key);
  let num = saved >= 1 && Math.floor(saved) <= doc.numPages ? Math.floor(saved) : 1;
  let offset = saved >= num && saved < num + 1 ? saved - num : 0;
  let zoom = 0, scale = 1, revision = 0, searchId = 0;
  let active: PDFPageProxy | undefined;
  let canvas: HTMLCanvasElement | undefined;
  let task: RenderTask | undefined;
  let layer: TextLayer | undefined;
  let index: ReturnType<typeof indexText> | undefined;
  let hit: { start: number; end: number } | undefined;

  const prev = button('‹', zh ? '上一页' : 'Previous page', () => jump(num - 1));
  const field = add(bar, 'input');
  field.inputMode = 'numeric';
  field.setAttribute('aria-label', zh ? '页码' : 'Page');
  field.onchange = () => jump(Number(field.value));
  field.onkeydown = event => { if (event.key === 'Enter') field.blur(); };
  add(bar, 'span').textContent = `/ ${doc.numPages}`;
  const next = button('›', zh ? '下一页' : 'Next page', () => jump(num + 1));
  button('−', zh ? '缩小' : 'Zoom out', () => resize(scale / 1.25));
  const percent = add(bar, 'span');
  button('+', zh ? '放大' : 'Zoom in', () => resize(scale * 1.25));
  const fit = button(zh ? '适宽' : 'Fit width', zh ? '适应宽度' : 'Fit width', () => resize(0));
  const query = add(bar, 'input');
  query.type = 'search';
  query.placeholder = zh ? '搜索 PDF' : 'Find in PDF';
  query.oninput = resetSearch;
  query.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) void search(event.shiftKey).catch(fail);
  };
  button('↑', zh ? '上一处' : 'Previous match', () => void search(true).catch(fail));
  button('↓', zh ? '下一处' : 'Next match', () => void search(false).catch(fail));
  const status = add(bar, 'span');
  status.setAttribute('role', 'status');

  function clearPage() {
    revision++;
    task?.cancel();
    layer?.cancel();
    active?.cleanup();
    if (canvas) canvas.width = canvas.height = 0;
    paper.replaceChildren();
    active = task = layer = canvas = index = undefined;
  }

  function jump(page: number) {
    field.value = String(num);
    if (!Number.isInteger(page) || page < 1 || page > doc.numPages || page === num) return;
    resetSearch();
    num = page;
    offset = 0;
    void show().catch(fail);
  }
  function resize(value: number) {
    zoom = value ? Math.max(.1, Math.min(8, value)) : 0;
    void show().catch(fail);
  }

  async function show() {
    clearPage();
    const id = revision;
    field.value = String(num);
    prev.disabled = num === 1;
    next.disabled = num === doc.numPages;
    fit.setAttribute('aria-pressed', String(!zoom));
    percent.textContent = '…';
    try {
      const page = await doc.getPage(num);
      if (id !== revision) return;
      active = page;
      const width = Math.max(1, scroll.clientWidth - 24);
      scale = zoom || width / page.getViewport({ scale: 1 }).width;
      const viewport = page.getViewport({ scale });
      paper.style.width = `${viewport.width}px`;
      paper.style.height = `${viewport.height}px`;
      percent.textContent = `${Math.round(scale * 100)}%`;
      canvas = add(paper, 'canvas');
      // 只限制位图分辨率，超大页面仍按指定比例排版。
      const ratio = Math.min(devicePixelRatio, 8192 / Math.max(viewport.width, viewport.height), Math.sqrt(16_777_216 / (viewport.width * viewport.height)));
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      const container = add(paper, 'div', 'ck-pdf-text');
      container.style.setProperty('--total-scale-factor', String(scale * viewport.userUnit));
      scroll.scrollTop = offset * paper.offsetHeight;
      scroll.scrollLeft = 0;
      position(key, num + offset);
      task = page.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      const [, content] = await Promise.all([task.promise, page.getTextContent()]);
      if (id !== revision) return;
      index = indexText(content);
      layer = new TextLayer({ container, viewport, textContentSource: content });
      await layer.render();
      if (id === revision) highlight();
    } catch (error) {
      if (id === revision) throw error;
    }
  }

  function highlight() {
    paper.querySelectorAll('mark').forEach(m => m.replaceWith(m.textContent ?? ''));
    if (!hit || !layer || !index) return;
    const { start, end } = hit;
    for (let i = 0; i < layer.textDivs.length; i++) {
      const from = index.starts[i];
      if (from >= end) break;
      const str = layer.textContentItemsStr[i];
      if (!str || from + str.length <= start) continue;
      const mark = document.createElement('mark');
      const left = Math.max(0, start - from);
      mark.textContent = str.slice(left, end - from);
      layer.textDivs[i].replaceChildren(str.slice(0, left), mark, str.slice(end - from));
    }
    const rect = paper.querySelector('mark')?.getBoundingClientRect();
    if (rect) {
      const box = scroll.getBoundingClientRect();
      scroll.scrollTop += rect.top - box.top - box.height / 2;
      scroll.scrollLeft += rect.left - box.left - box.width / 2;
    }
  }
  function resetSearch() {
    searchId++;
    hit = undefined;
    status.textContent = '';
    highlight();
  }
  async function search(back: boolean) {
    const term = query.value.trim();
    if (!term) return query.focus();
    const id = ++searchId;
    const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'giu');
    // 逐页提取，到下一处即停；绕回起始页时允许再次命中。
    for (let n = 0; n < doc.numPages + (hit ? 1 : 0); n++) {
      const p = (num - 1 + (back ? -n : n) + doc.numPages) % doc.numPages + 1;
      status.textContent = `${p}/${doc.numPages}…`;
      let data = p === num ? index : undefined;
      if (!data) {
        const page = await doc.getPage(p);
        if (id !== searchId) return;
        data = indexText(await page.getTextContent());
        if (p !== num) page.cleanup();
        if (id !== searchId) return;
      }
      let match: RegExpExecArray | undefined;
      for (const m of data.text.matchAll(pattern)) {
        if (!n && hit && (back ? m.index >= hit.start : m.index < hit.end)) continue;
        match = m;
        if (!back) break;
      }
      if (!match) continue;
      hit = { start: match.index, end: match.index + match[0].length };
      status.textContent = '';
      if (p === num) return highlight();
      num = p;
      offset = 0;
      return show();
    }
    status.textContent = zh ? '未找到' : 'No matches';
  }

  let width = scroll.clientWidth;
  const observer = new ResizeObserver(() => {
    if (!zoom && width !== scroll.clientWidth && scroll.clientWidth) resize(0);
    width = scroll.clientWidth;
  });
  observer.observe(scroll);
  scroll.onscroll = () => {
    if (active && paper.offsetHeight) offset = Math.max(0, scroll.scrollTop) / paper.offsetHeight;
  };
  scroll.addEventListener('scrollend', () => position(key, num + offset), { signal });
  signal.addEventListener('abort', () => {
    searchId++;
    observer.disconnect();
    position(key, num + offset);
    clearPage();
  }, { once: true });
  await show();
}
