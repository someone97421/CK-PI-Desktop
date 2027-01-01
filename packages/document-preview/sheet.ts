import SheetWorker from './sheet-worker?worker&inline';
import { column, display, index, limits, type Range, type Result } from './sheet-model';
import { css } from './sheet-style';

type Options = { name: string; zh: boolean; signal: AbortSignal; key: string };
type Position = { left: number; top: number; r: number; c: number };
const history = new Map<string, { active: number; positions: Position[] }>();
const gutter = 48, header = 25;

function parse(bytes: Uint8Array, signal: AbortSignal, zh: boolean) {
  const worker = new SheetWorker();
  let timer: number;
  let abort: () => void;
  return new Promise<Result>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, {once: true});
    timer = window.setTimeout(() => reject(new Error(zh ? '表格解析超时' : 'Spreadsheet parsing timed out')), 30000);
    worker.onerror = () => reject(new Error(zh ? '无法启动表格解析器' : 'Spreadsheet worker failed'));
    worker.onmessage = event => resolve(event.data);
    worker.postMessage(bytes);
  }).finally(() => {
    worker.terminate();
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  });
}

function offsets(start: number, count: number, sizes: number[], fallback: number) {
  const out = [start];
  for (let i = 0; i < count; i++) out.push(out[i] + Math.round(Math.max(14, Math.min(sizes[i] || fallback, 2048))));
  return out;
}
function locate(edges: number[], px: number) {
  let low = 0, high = edges.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (edges[mid] <= px) low = mid;
    else high = mid;
  }
  return low;
}
function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const el = document.createElement(tag);
  if (cls) el.className = 'ck-sheet-' + cls;
  el.textContent = text;
  return el;
}
function place(el: HTMLElement, left: number, top: number, width: number, height: number) {
  el.style.cssText = `left:${left}px;top:${top}px;width:${width}px;height:${height}px;`;
}

export async function renderSheet(el: HTMLElement, bytes: Uint8Array, options: Options): Promise<void> {
  const {signal, key, zh} = options;
  const t = (cn: string, en: string) => zh ? cn : en;
  if (signal.aborted) return;
  const tooBig = t('表格超出预览大小限制', 'Spreadsheet exceeds preview size limits');
  if (bytes.length > limits.bytes) throw new Error(tooBig);
  const result = await parse(bytes, signal, zh);
  if (signal.aborted) return;
  if ('error' in result) throw new Error(result.error === 'size' ? tooBig : t('无法读取表格，文件可能已加密或损坏', 'Cannot read spreadsheet. It may be encrypted or damaged.'));
  const { sheets } = result;
  const state = history.get(key) ?? {active: 0, positions: []};
  history.delete(key);
  history.set(key, state);
  if (history.size > 32) history.delete(history.keys().next().value!);
  const root = node('div', 'root');
  const tools = node('div', 'tools');
  const tabs = node('select');
  tabs.setAttribute('aria-label', t('工作表', 'Worksheet'));
  for (const sheet of sheets) tabs.append(node('option', '', sheet.name));
  const toggle = node('button', '', t('公式', 'Formulas'));
  toggle.setAttribute('aria-pressed', 'false');
  const copy = node('button', '', t('复制', 'Copy'));
  const search = node('input');
  search.type = 'search';
  search.placeholder = t('查找本表', 'Find in sheet');
  search.setAttribute('aria-label', search.placeholder);
  const count = node('output');
  const prev = node('button', '', '↑'), next = node('button', '', '↓');
  prev.title = t('上一个', 'Previous');
  next.title = t('下一个', 'Next');
  tools.append(tabs, toggle, copy, search, count, prev, next);
  for (const button of tools.querySelectorAll('button')) button.type = 'button';
  if (result.truncated) {
    const notice = node('span', 'notice', t('预览已截断', 'Preview truncated'));
    notice.title = t('最多 8 张表、共 5000 行 / 8 万格、60 列、单格 2000 字、共 2M 字', 'Up to 8 sheets, 5,000 rows, 60 columns, 80,000 cells, 2,000 characters per cell and 2M characters total');
    tools.append(notice);
  }
  const detail = node('div', 'detail');
  const address = node('span', 'addr'), content = node('div', 'content');
  detail.append(address, content);
  const grid = node('div', 'grid'), body = node('div', 'body'), box = node('div', 'box');
  grid.tabIndex = 0;
  grid.append(body);
  root.append(node('style', '', css), tools, detail, grid);
  el.replaceChildren(root);

  let sheet = sheets[0], x: number[], y: number[], formulas = false;
  let anchor: Range, end: Range, selected: Range;
  const merged = new Map<number, Range>();
  const area = (r: number, c: number) => merged.get(index(r, c)) ?? {r, c, bottom:r, right:c};
  let frame = 0;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function draw() {
    frame = 0;
    const {scrollTop: top, scrollLeft: left} = grid;
    const first = locate(y, top + header), last = locate(y, top + grid.clientHeight);
    const start = locate(x, left + gutter), finish = locate(x, left + grid.clientWidth);
    const fragment = document.createDocumentFragment();
    const seen = new Set<Range>();
    for (let r = first; r <= last; r++) {
      for (let c = start; c <= finish; c++) {
        const range = area(r, c);
        if (seen.has(range)) continue;
        seen.add(range);
        const cell = sheet.cells[index(range.r, range.c)];
        const item = node('div', 'cell', display(cell, formulas));
        place(item, x[range.c], y[range.r], x[range.right + 1] - x[range.c], y[range.bottom + 1] - y[range.r]);
        if (cell?.number) item.style.textAlign = 'right';
        if (cell?.style) item.style.cssText += ';' + cell.style;
        fragment.append(item);
      }
      const label = node('div', 'label', String(r + 1));
      place(label, left, y[r], gutter, y[r + 1] - y[r]);
      fragment.append(label);
    }
    for (let c = start; c <= finish; c++) {
      const label = node('div', 'label', column(c));
      place(label, x[c], top, x[c + 1] - x[c], header);
      fragment.append(label);
    }
    const corner = node('div', 'label');
    place(corner, left, top, gutter, header);
    fragment.append(corner, box);
    body.replaceChildren(fragment);
  }

  function select(target: Range, extend = false, reveal = false) {
    if (!extend) anchor = target;
    end = target;
    selected = {r: Math.min(anchor.r, end.r), c: Math.min(anchor.c, end.c), bottom: Math.max(anchor.bottom, end.bottom), right: Math.max(anchor.right, end.right)};
    const {r, c, bottom, right} = selected;
    place(box, x[c], y[r], x[right + 1] - x[c], y[bottom + 1] - y[r]);
    address.textContent = column(c) + (r + 1) + (anchor === end ? '' : ':' + column(right) + (bottom + 1));
    const cell = sheet.cells[index(end.r, end.c)];
    content.textContent = display(cell, formulas);
    content.title = cell?.formula || '';
    content.scrollLeft = 0;
    copy.textContent = t('复制', 'Copy');
    if (!reveal) return;
    if (y[end.r] < grid.scrollTop + header || y[end.bottom + 1] > grid.scrollTop + grid.clientHeight) grid.scrollTop = y[end.r] - header;
    if (x[end.c] < grid.scrollLeft + gutter || x[end.right + 1] > grid.scrollLeft + grid.clientWidth) grid.scrollLeft = x[end.c] - gutter;
  }
  function save() {
    state.positions[state.active] = {left: grid.scrollLeft, top: grid.scrollTop, r: end.r, c: end.c};
  }
  function switchSheet(i: number) {
    tabs.selectedIndex = state.active = i;
    sheet = sheets[i];
    merged.clear();
    for (const range of sheet.merges) {
      for (let r = range.r; r <= range.bottom; r++) {
        for (let c = range.c; c <= range.right; c++) merged.set(index(r, c), range);
      }
    }
    x = offsets(gutter, sheet.cols, sheet.widths, 105);
    y = offsets(header, sheet.rows, sheet.heights, 25);
    body.style.width = x[sheet.cols] + 'px';
    body.style.height = y[sheet.rows] + 'px';
    const pos = state.positions[i];
    grid.scrollLeft = pos?.left ?? 0;
    grid.scrollTop = pos?.top ?? 0;
    select(area(Math.min(pos?.r ?? 0, sheet.rows - 1), Math.min(pos?.c ?? 0, sheet.cols - 1)));
    find();
    schedule();
  }
  function pointer(e: PointerEvent) {
    const rect = grid.getBoundingClientRect();
    return area(locate(y, e.clientY - rect.top + grid.scrollTop), locate(x, e.clientX - rect.left + grid.scrollLeft));
  }
  grid.onpointerdown = e => {
    if (e.button !== 0 || !(e.target instanceof Element && e.target.classList.contains('ck-sheet-cell'))) return;
    grid.focus({preventScroll:true});
    grid.setPointerCapture(e.pointerId);
    select(pointer(e), e.shiftKey);
  };
  grid.onpointermove = e => {
    if (grid.hasPointerCapture(e.pointerId) && e.pointerType !== 'touch') select(pointer(e), true, true);
  };
  grid.onscroll = () => { save(); schedule(); };
  grid.onkeydown = e => {
    const {r, c, right, bottom} = end;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
      anchor = area(0, 0);
      select(area(sheet.rows - 1, sheet.cols - 1), true);
    } else {
      let row = r, col = c;
      if (e.key === 'ArrowUp') row--;
      else if (e.key === 'ArrowDown') row = bottom + 1;
      else if (e.key === 'ArrowLeft') col--;
      else if (e.key === 'ArrowRight') col = right + 1;
      else return;
      if (row >= 0 && row < sheet.rows && col >= 0 && col < sheet.cols) select(area(row, col), e.shiftKey, true);
    }
    e.preventDefault();
  };
  function clipboard() {
    if (anchor === end) return display(sheet.cells[index(end.r, end.c)], formulas);
    const lines = [];
    for (let r = selected.r; r <= selected.bottom; r++) {
      const values = [];
      for (let c = selected.c; c <= selected.right; c++) {
        const value = display(sheet.cells[index(r, c)], formulas);
        values.push(/[\t\n\r"]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
      }
      lines.push(values.join('\t'));
    }
    return lines.join('\n');
  }
  grid.oncopy = e => {
    if (!e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', clipboard());
  };
  copy.onclick = async () => {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(clipboard());
      else {
        grid.focus();
        if (!document.execCommand('copy')) throw new Error();
      }
      copy.textContent = t('已复制', 'Copied');
    } catch { copy.textContent = t('复制失败', 'Copy failed'); }
  };
  let hits: number[] = [], current = -1;
  function jump(step: number) {
    if (!hits.length) return;
    current = (current + step + hits.length) % hits.length;
    const id = hits[current];
    select(area(Math.floor(id / limits.cols), id % limits.cols), false, true);
    count.value = `${current + 1}/${hits.length}`;
  }
  function find() {
    const query = search.value.toLowerCase();
    hits = query ? Object.keys(sheet.cells).map(Number).filter(id => display(sheet.cells[id], formulas).toLowerCase().includes(query)) : [];
    current = -1;
    prev.disabled = next.disabled = !hits.length;
    count.value = query ? '0/0' : '';
    jump(1);
  }
  search.oninput = find;
  search.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) jump(e.shiftKey ? -1 : 1); };
  root.onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      search.select();
    }
  };
  prev.onclick = () => jump(-1);
  next.onclick = () => jump(1);
  toggle.onclick = () => {
    formulas = !formulas;
    toggle.setAttribute('aria-pressed', String(formulas));
    select(end, true);
    find();
    schedule();
  };
  tabs.onchange = () => { save(); switchSheet(tabs.selectedIndex); };
  switchSheet(Math.min(state.active, sheets.length - 1));
  const observer = new ResizeObserver(schedule);
  observer.observe(grid);
  signal.addEventListener('abort', () => {
    if (grid.isConnected) save();
    observer.disconnect();
    cancelAnimationFrame(frame);
    root.remove();
  }, {once:true});
}
