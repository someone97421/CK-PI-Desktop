"use strict";

// 在画布自身脚本前运行。保留 / 和 /canvas/:id 给前端路由，只给网络请求加视图前缀。
function installCanvas(prefix) {
  const page = new URL(location.href);
  const channel = page.searchParams.get("embedChannel");
  const notify = (stage) => parent.postMessage({ type: "pi-canvas:load", channel, stage }, "*");
  notify("page");
  addEventListener("error", event => {
    if (event.target instanceof HTMLScriptElement || event.target?.rel === "stylesheet") notify("resource");
    else if (event.error) notify("script");
  }, true);
  addEventListener("unhandledrejection", () => notify("script"));

  // 不透明源不能访问远控页的 Storage。画布持久数据仍读写原来的 NAS API。
  for (const name of ["localStorage", "sessionStorage"]) {
    const items = new Map();
    Object.defineProperty(window, name, { value: {
      get length() { return items.size; },
      key: i => [...items.keys()][i] ?? null,
      getItem: key => items.get(String(key)) ?? null,
      setItem: (key, value) => items.set(String(key), String(value)),
      removeItem: key => items.delete(String(key)),
      clear: () => items.clear(),
    } });
  }
  if (!crypto.randomUUID) crypto.randomUUID = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    return Array.from(bytes, (n, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0")).join("");
  };

  function route(input, socket = false) {
    if (typeof input === "string" && /^(data|blob):/i.test(input)) return input;
    let url;
    try { url = new URL(input, page); } catch { return input; }
    if (url.host !== page.host || !/^(https?|wss?):$/.test(url.protocol)) return input;
    url.protocol = socket ? (page.protocol === "https:" ? "wss:" : "ws:") : page.protocol;
    if (!url.pathname.startsWith(prefix + "/")) url.pathname = prefix + url.pathname;
    return url.href;
  }
  const fetchPage = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const request = input instanceof Request;
    const url = route(request ? input.url : input);
    if (!String(url).startsWith(page.origin + prefix + "/")) return fetchPage(input, options);
    const response = await fetchPage(request ? new Request(url, input) : url, { ...options, mode: "cors", credentials: "omit" });
    if (response.status === 401 || response.headers.has("x-nas-login-required")) notify("auth");
    return response;
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...args) { return open.call(this, method, route(url), ...args); };
  window.WebSocket = class extends WebSocket {
    constructor(url, ...args) { super(route(url, true), ...args); }
  };
  window.EventSource = class extends EventSource {
    constructor(url, ...args) { super(route(url), ...args); }
  };

  // Vite 通过属性追加预加载链接，React 则会用 setAttribute 写入图片和视频地址。
  const attributes = new Map([
    [HTMLImageElement, ["src"]], [HTMLMediaElement, ["src"]], [HTMLVideoElement, ["poster"]],
    [HTMLSourceElement, ["src"]], [HTMLLinkElement, ["href"]], [HTMLScriptElement, ["src"]],
    [HTMLAnchorElement, ["href"]],
  ]);
  function resource(node, input) {
    if (!input || node instanceof HTMLAnchorElement && !node.hasAttribute("download") && !/^\/(?:assets|api)\//.test(input)) return input;
    const url = route(input);
    if (String(url).startsWith(page.origin + prefix + "/")) {
      const media = node instanceof HTMLSourceElement ? node.parentElement : node;
      if (media instanceof HTMLImageElement || media instanceof HTMLMediaElement) media.crossOrigin = "anonymous";
    }
    return url;
  }
  const set = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    if (name === "src" || name === "href" || name === "poster") {
      for (const [type, names] of attributes) {
        if (this instanceof type && names.includes(name)) { value = resource(this, value); break; }
      }
    }
    return set.call(this, name, value);
  };
  for (const [type, names] of attributes) for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(type.prototype, name);
    if (descriptor?.set) Object.defineProperty(type.prototype, name, {
      ...descriptor, set(value) { descriptor.set.call(this, resource(this, value)); },
    });
  }
  // React 可能先给游离的 source 赋值，插入视频时才有父节点可设置跨源模式。
  for (const method of ["appendChild", "insertBefore"]) {
    const insert = HTMLMediaElement.prototype[method];
    HTMLMediaElement.prototype[method] = function(child, ...args) {
      if (child instanceof HTMLSourceElement && child.src.startsWith(page.origin + prefix + "/")) this.crossOrigin = "anonymous";
      return insert.call(this, child, ...args);
    };
  }
}

function injectCanvas(html, prefix) {
  const bootstrap = `<script>(${installCanvas.toString()})(${JSON.stringify(prefix)})</script>` +
    `<script type="module" src="${prefix}/__pi_canvas_capture.js"></script>`;
  const source = html.replace(/<(?:link|script|img|video|audio|source)\b[^>]*>/gi, tag => {
    const mapped = tag.replace(/(\s(?:src|href|poster)\s*=\s*["'])\/(?!\/)/gi, `$1${prefix}/`);
    return mapped !== tag && /^<(img|video|audio)\b/i.test(tag) && !/\scrossorigin\b/i.test(tag)
      ? mapped.replace(/^<\w+/, '$& crossorigin="anonymous"') : mapped;
  });
  const head = /<head\b[^>]*>/i;
  return head.test(source) ? source.replace(head, tag => tag + bootstrap) : bootstrap + source;
}

module.exports = { injectCanvas };
