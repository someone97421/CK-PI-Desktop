import { renderAsync, type HElement } from 'docx-preview';

// 在无浏览上下文的文档中创建节点：docx-preview 会异步给 img.src 赋值，
// 即使外链关系已移除，直接使用默认 DOM 也可能把 null 当作相对 URL 请求。
function wordFactory(doc: Document) {
  function h(item: HElement | Node | string): Node {
    if (typeof item === 'string') return doc.createTextNode(item);
    if (item instanceof Node) return item;
    const { tagName, ns, className, style, children } = item;
    if (tagName === '#comment') return doc.createComment('');
    const el = ns ? doc.createElementNS(ns, tagName) : doc.createElement(tagName);
    if (className) el.setAttribute('class', className);
    if (item.lang) el.setAttribute('lang', item.lang);
    if (item.colSpan) el.setAttribute('colspan', item.colSpan);
    if (typeof style === 'string') el.setAttribute('style', style);
    else if (style && (el instanceof HTMLElement || el instanceof SVGElement || el instanceof MathMLElement)) Object.assign(el.style, style);
    children?.forEach(child => el.appendChild(h(child)));
    return el;
  }
  return h;
}

// 只保留普通排版规则。构造样式表不会加载 @import；不把原始 CSS 挂到宿主文档。
const resource = /\\|\/\*|(?:url|image|image-set)\s*\(|:host|::slotted/i;
export async function renderWord(host: HTMLElement, data: Uint8Array, signal: AbortSignal) {
  const doc = document.implementation.createHTMLDocument();
  await renderAsync(data, doc.body, doc.head, {
    className: 'ck-office-doc', h: wordFactory(doc), renderAltChunks: false, ignoreFonts: true,
    useBase64URL: true, ignoreLastRenderedPageBreak: false, hideWrapperOnPrint: false,
  });
  signal.throwIfAborted();
  for (const el of doc.body.querySelectorAll('[src],[href]')) {
    for (const key of ['src', 'href']) {
      const value = el.getAttribute(key);
      if (value !== null && !/^data:image\/(?:png|jpe?g|gif|bmp|webp|tiff?|svg\+xml);base64,/i.test(value)) el.removeAttribute(key);
    }
  }
  for (const el of doc.body.querySelectorAll('[style],[fill],[stroke]')) {
    for (const key of ['style', 'fill', 'stroke']) {
      if (resource.test(el.getAttribute(key) ?? '')) el.removeAttribute(key);
    }
  }
  const shadow = host.attachShadow({ mode: 'open' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(Array.from(doc.head.querySelectorAll('style'), el => el.textContent).join('\n'));
  for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
    const rule = sheet.cssRules[i];
    if (!(rule instanceof CSSStyleRule) || resource.test(rule.cssText)) sheet.deleteRule(i);
  }
  sheet.insertRule('.ck-office-doc-wrapper { padding:0; background:none; width:max-content; min-width:100% }', sheet.cssRules.length);
  sheet.insertRule('.ck-office-doc-wrapper > section.ck-office-doc { width:210mm; margin:0 0 16px; box-shadow:0 2px 8px #0002 }', sheet.cssRules.length);
  shadow.adoptedStyleSheets = [sheet];
  shadow.append(...doc.body.childNodes);
  return Array.from(shadow.querySelectorAll<HTMLElement>('.ck-office-doc-wrapper > section'));
}

// 一个词可能跨多个不同格式的 run。按段落查找，仅在定位当前结果时构造 Range。
export function searchWord(pages: HTMLElement[], query: string) {
  const matches: { paragraph: Element; start: number; page: number }[] = [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  pages.forEach((section, page) => {
    for (const paragraph of section.querySelectorAll('p')) {
      for (const match of (paragraph.textContent ?? '').matchAll(pattern)) {
        matches.push({ paragraph, start: match.index, page });
      }
    }
  });
  return matches;
}

export function wordRange(paragraph: Element, start: number, length: number) {
  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const end = offset + (node.textContent?.length ?? 0);
    if (start >= offset && start < end) range.setStart(node, start - offset);
    if (start + length <= end) {
      range.setEnd(node, start + length - offset);
      break;
    }
    offset = end;
  }
  return range;
}
