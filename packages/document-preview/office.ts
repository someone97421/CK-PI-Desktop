import { position as remember } from './position';
import { PptxViewer, type SlideHandle, type TextSearchResult } from '@aiden0z/pptx-renderer/browser';
import { staticOfficePackage } from './office-package';
import { renderWord, searchWord, wordRange } from './office-word';

const css = `
.ck-office-root { display:flex; flex-direction:column; width:100%; height:100%; overflow:hidden; color:var(--dp-fg); background:var(--dp-bg); font:13px/1.4 system-ui,sans-serif }
.ck-office-bar,.ck-office-group { display:flex; align-items:center; gap:4px }
.ck-office-bar { flex-wrap:wrap; gap:5px 12px; padding:6px 8px; border-bottom:1px solid var(--dp-line) }
.ck-office-bar button,.ck-office-bar input,.ck-office-thumb { font:inherit; color:inherit; background:transparent; border:1px solid var(--dp-line); border-radius:5px; box-sizing:border-box; padding:3px 6px; min-width:28px; height:28px }
.ck-office-bar button,.ck-office-thumb { cursor:pointer }
.ck-office-bar button:disabled { opacity:.45; cursor:default }
.ck-office-bar button:hover:not(:disabled),.ck-office-bar [aria-pressed=true],.ck-office-thumb:hover,.ck-office-thumb[aria-current=true] { border-color:var(--dp-accent); color:var(--dp-accent) }
.ck-office-bar span { font-variant-numeric:tabular-nums; color:var(--dp-muted); white-space:nowrap }
.ck-office-body { display:flex; flex:1; min-height:0 }
.ck-office-scroll,.ck-office-rail { overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; padding:12px; overflow-anchor:none }
.ck-office-scroll { flex:1; min-width:0; position:relative; background:color-mix(in srgb,var(--dp-fg) 7%,var(--dp-bg)) }
.ck-office-paper { width:max-content; margin:auto; contain:layout style; color:#111; font:12pt/normal serif; color-scheme:light; text-align:left; user-select:text }
.ck-office-rail { border-right:1px solid var(--dp-line); padding:8px; flex:none }
.ck-office-thumb { display:block; padding:4px; height:auto; margin-bottom:6px; text-align:center }
.ck-office-thumb > div { width:104px; pointer-events:none; overflow:hidden; color:#111; text-align:left; background:white }
.ck-office-find { width:9em }
.ck-office-page { width:4.5em; text-align:center }
`;

function div(suffix: string, parent: HTMLElement) {
  const el = document.createElement('div');
  el.className = `ck-office-${suffix}`;
  parent.append(el);
  return el;
}

function thumbnails(rail: HTMLElement, viewer: PptxViewer, jump: (index: number) => void, signal: AbortSignal) {
  const mounted = new Map<Element, SlideHandle>();
  const observer = new IntersectionObserver(entries => {
    if (signal.aborted) return;
    for (const { target, isIntersecting } of entries) {
      const handle = mounted.get(target);
      if (isIntersecting && !handle && target instanceof HTMLElement) {
        const slide = viewer.renderThumbnailToContainer(Number(target.dataset.index), target, { width: 104 });
        if (slide) mounted.set(target, slide);
      } else if (!isIntersecting && handle) {
        handle.dispose();
        mounted.delete(target);
      }
    }
  }, { root: rail, rootMargin: '160px' });
  signal.addEventListener('abort', () => {
    observer.disconnect();
    mounted.forEach(handle => handle.dispose());
  }, { once: true });
  for (let i = 0; i < viewer.slideCount; i++) {
    const button = document.createElement('button');
    button.className = 'ck-office-thumb';
    button.type = 'button';
    const preview = div('mini', button);
    preview.inert = true;
    preview.dataset.index = String(i);
    preview.style.aspectRatio = `${viewer.slideWidth}/${viewer.slideHeight}`;
    button.append(String(i + 1));
    button.onclick = () => jump(i);
    rail.append(button);
    observer.observe(preview);
  }
}

export async function renderOffice(el: HTMLElement, bytes: Uint8Array, options: {
  name: string; zh: boolean; signal: AbortSignal; key: string;
}): Promise<void> {
  const { name, zh, signal, key } = options;
  const slides = /\.pptx$/i.test(name);
  signal.throwIfAborted();
  const data = await staticOfficePackage(bytes, slides, zh, signal);
  signal.throwIfAborted();
  const root = div('root', el);
  const style = document.createElement('style');
  style.textContent = css;
  root.append(style);
  const bar = div('bar', root);
  const body = div('body', root);
  const rail = div('rail', body);
  rail.hidden = !slides || el.clientWidth < 640;
  const scroll = div('scroll', body);
  scroll.tabIndex = 0;
  const paper = div('paper', scroll);
  const viewer = slides ? new PptxViewer(paper, {
    externalMedia: 'block', pdfjs: false, fitMode: 'none', scrollContainer: scroll, lazyMedia: true, lazySlides: true,
  }) : null;
  function dispose() {
    viewer?.destroy();
    root.remove();
  }
  signal.addEventListener('abort', dispose, { once: true });
  let pages: HTMLElement[];
  try {
    if (viewer) {
      await viewer.open(data, { signal, listOptions: { windowed: true } });
      signal.throwIfAborted();
      pages = Array.from(paper.querySelectorAll<HTMLElement>(':scope > [data-slide-index]'));
    } else {
      pages = await renderWord(paper, data, signal);
    }
    if (!pages.length) throw new Error(zh ? '没有可预览的页面' : 'No pages to preview');
  } catch (error) {
    signal.removeEventListener('abort', dispose);
    if (!signal.aborted) dispose();
    throw error;
  }

  function button(group: HTMLElement, text: string, label: string, action: () => void) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = text;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.onclick = action;
    group.append(btn);
    return btn;
  }
  function input(group: HTMLElement, suffix: string, label: string) {
    const field = document.createElement('input');
    field.className = `ck-office-${suffix}`;
    field.setAttribute('aria-label', label);
    group.append(field);
    return field;
  }

  let current = -1;
  const nav = div('group', bar);
  if (viewer) {
    thumbnails(rail, viewer, jump, signal);
    const toggle = button(nav, '▤', zh ? '缩略图' : 'Thumbnails', () => {
      rail.hidden = !rail.hidden;
      toggle.setAttribute('aria-pressed', String(!rail.hidden));
      revealThumbnail();
    });
    toggle.setAttribute('aria-pressed', String(!rail.hidden));
  }
  const prev = button(nav, '‹', zh ? '上一页' : 'Previous page', () => jump(current - 1));
  const page = input(nav, 'page', zh ? '页码' : 'Page');
  page.inputMode = 'numeric';
  page.onfocus = () => page.select();
  page.onchange = () => {
    if (Number.isInteger(Number(page.value))) jump(Number(page.value) - 1);
    page.value = String(current + 1);
  };
  page.onkeydown = event => { if (event.key === 'Enter') page.blur(); };
  const count = document.createElement('span');
  count.textContent = `/ ${pages.length}`;
  nav.append(count);
  const next = button(nav, '›', zh ? '下一页' : 'Next page', () => jump(current + 1));

  function revealThumbnail() {
    const item = rail.children[current];
    if (!item || rail.hidden) return;
    const box = item.getBoundingClientRect(), bounds = rail.getBoundingClientRect();
    if (box.top < bounds.top || box.bottom > bounds.bottom) rail.scrollTop += box.top - bounds.top - (bounds.height - box.height) / 2;
  }
  function select(index: number) {
    if (current === index) return;
    rail.children[current]?.removeAttribute('aria-current');
    current = index;
    rail.children[index]?.setAttribute('aria-current', 'true');
    revealThumbnail();
    page.value = String(index + 1);
    prev.disabled = index === 0;
    next.disabled = index === pages.length - 1;
  }
  function jump(index: number) {
    index = Math.max(0, Math.min(pages.length - 1, index));
    scroll.scrollTop += pages[index].getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12;
    select(index);
  }
  function track() {
    const top = scroll.getBoundingClientRect().top + 16;
    let lo = 0, hi = pages.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (pages[mid].getBoundingClientRect().top <= top) lo = mid;
      else hi = mid;
    }
    const bottom = scroll.scrollTop > 0 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 1;
    if (!bottom || current < lo) select(bottom ? pages.length - 1 : lo);
  }

  const zoom = div('group', bar);
  let scale = 1, fit = true;
  const minus = button(zoom, '−', zh ? '缩小' : 'Zoom out', () => resize(scale / 1.2));
  const percent = button(zoom, '', zh ? '原始大小' : 'Actual size', () => resize(1));
  const plus = button(zoom, '+', zh ? '放大' : 'Zoom in', () => resize(scale * 1.2));
  const width = button(zoom, zh ? '适宽' : 'Fit width', zh ? '适应宽度' : 'Fit width', () => resize());
  function resize(value?: number) {
    if (!paper.offsetWidth || scroll.clientWidth <= 24) return;
    const top = scroll.scrollTop / scale;
    fit = value === undefined;
    scale = Math.min(4, Math.max(.1, value ?? (scroll.clientWidth - 24) / paper.offsetWidth));
    paper.style.zoom = String(scale);
    percent.textContent = `${Math.round(scale * 100)}%`;
    minus.disabled = scale <= .1;
    plus.disabled = scale >= 4;
    width.setAttribute('aria-pressed', String(fit));
    scroll.scrollTop = top * scale;
    track();
  }
  const observer = new ResizeObserver(() => fit ? resize() : track());
  observer.observe(scroll);
  resize();
  scroll.scrollTop = remember(key) * scale;
  track();
  let timer: ReturnType<typeof setTimeout>;
  let position = scroll.scrollTop / scale;
  scroll.onscroll = () => {
    track();
    position = scroll.scrollTop / scale;
    clearTimeout(timer);
    timer = setTimeout(() => remember(key, position), 250);
  };
  signal.removeEventListener('abort', dispose);
  signal.addEventListener('abort', () => {
    observer.disconnect();
    scroll.onscroll = null;
    clearTimeout(timer);
    remember(key, scroll.clientHeight ? scroll.scrollTop / scale : position);
    dispose();
  }, { once: true });

  const find = div('group', bar);
  const field = input(find, 'find', zh ? '查找' : 'Find');
  field.type = 'search';
  field.placeholder = zh ? '查找' : 'Find';
  const status = document.createElement('span');
  status.setAttribute('aria-live', 'polite');
  find.append(status);
  const up = button(find, '↑', zh ? '上一处' : 'Previous match', () => move(-1));
  const down = button(find, '↓', zh ? '下一处' : 'Next match', () => move(1));
  let hits: TextSearchResult[] | ReturnType<typeof searchWord> = [];
  let index = 0, marker: HTMLElement | undefined;
  let searchRevision = 0;
  async function move(delta: number) {
    const revision = ++searchRevision;
    viewer?.clearSearchHighlights();
    marker?.remove();
    up.disabled = down.disabled = !hits.length;
    if (!hits.length) {
      status.textContent = field.value ? '0/0' : '';
      return;
    }
    index = (index + delta + hits.length) % hits.length;
    status.textContent = `${index + 1}/${hits.length}`;
    const hit = hits[index];
    if ('slideIndex' in hit) {
      jump(hit.slideIndex);
      const highlight = await viewer?.highlightSearchResult(hit, { scrollIntoView: false });
      if (signal.aborted || revision !== searchRevision) highlight?.dispose();
      else highlight?.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else {
      const range = wordRange(hit.paragraph, hit.start, field.value.length);
      const box = range.getBoundingClientRect(), section = pages[hit.page];
      const origin = section.getBoundingClientRect();
      marker = div('match', section);
      Object.assign(marker.style, {
        position: 'absolute', pointerEvents: 'none', background: '#ffbf0060', zIndex: '5',
        top: `${(box.top - origin.top) / scale}px`, left: `${(box.left - origin.left) / scale}px`,
        width: `${box.width / scale}px`, height: `${box.height / scale}px`,
      });
      marker.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }
  field.oninput = () => {
    hits = !field.value ? [] : viewer ? viewer.searchText(field.value) : searchWord(pages, field.value);
    index = 0;
    void move(0);
  };
  field.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) void move(event.shiftKey ? -1 : 1); };
  void move(0);
}
