import { createContext, destroyContext, domToCanvas } from 'modern-screenshot';

const initialUrl = performance.getEntriesByType('navigation')[0]?.name || location.href;
const channel = new URL(initialUrl).searchParams.get('embedChannel');

function visibleRect(rect) {
  const { x, y, width, height } = rect ?? {};
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new Error('画布截图区域无效');
  }
  const left = Math.max(0, Math.floor(x));
  const top = Math.max(0, Math.floor(y));
  const right = Math.min(innerWidth, Math.ceil(x + width));
  const bottom = Math.min(innerHeight, Math.ceil(y + height));
  if (right <= left || bottom <= top) throw new Error('截图区域在画布视口之外');
  return { left, top, width: right - left, height: bottom - top };
}

// 直接读取当前帧，避免克隆视频后重新加载、跳转，或等待直播流永远不会触发的 seeked。
function snapshotMedia(node, area) {
  const image = new Image();
  const style = getComputedStyle(node);
  for (const name of style) image.style.setProperty(name, style.getPropertyValue(name));
  // 媒体绕过库的子节点克隆，需单独补回直接父容器的滚动偏移。
  const parent = node.parentElement;
  if (parent && (parent.scrollLeft || parent.scrollTop)) {
    const transform = style.transform === 'none' ? '' : style.transform;
    image.style.transform = `translate(${-parent.scrollLeft}px, ${-parent.scrollTop}px) ${transform}`;
  }
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height || box.right <= area.left || box.bottom <= area.top ||
      box.left >= area.left + area.width || box.top >= area.top + area.height) return image;
  const width = node.videoWidth || node.naturalWidth;
  const height = node.videoHeight || node.naturalHeight;
  if (!width || !height) {
    if (node.poster && new URL(node.poster).origin === location.origin) image.src = node.poster;
    return image;
  }
  const scale = Math.min(1, Math.max(box.width / width, box.height / height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  try {
    canvas.getContext('2d').drawImage(node, 0, 0, canvas.width, canvas.height);
    image.src = canvas.toDataURL();
    return image;
  } catch (error) {
    // 某张外域素材不可读时保留其布局，不中断整个视口的截图。
    if (error.name !== 'SecurityError' && error.name !== 'InvalidStateError') throw error;
    return image;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

// 4.7.0 按深度优先顺序在进入子节点时调用 filter、退出元素时调用 onCloneEachNode。
// 只在克隆树中按原顺序插回媒体，不改动正在播放或交互的真实页面。
function cloneOptions(area) {
  const parents = [{ count: 0, media: [] }];
  return {
    filter(node) {
      if (node instanceof HTMLHeadElement || node instanceof HTMLIFrameElement || node instanceof HTMLSourceElement) return false;
      const parent = parents.at(-1);
      const index = parent.count++;
      if (node instanceof HTMLVideoElement || node instanceof HTMLImageElement) {
        parent.media.push({ index, image: snapshotMedia(node, area) });
        return false;
      }
      if (node.nodeType !== Node.TEXT_NODE) parents.push({ count: 0, media: [] });
      return true;
    },
    onCloneEachNode(clone) {
      for (const { index, image } of parents.pop().media) {
        clone.insertBefore(image, clone.childNodes[index] ?? null);
      }
    },
  };
}

async function capture(rect) {
  const { left, top, width, height } = visibleRect(rect);
  const viewportWidth = innerWidth;
  const viewportHeight = innerHeight;
  const context = await createContext(document.documentElement, {
    width, height,
    timeout: 5000,
    features: { restoreScrollPosition: true },
    fetch: { requestInit: { mode: 'same-origin', cache: 'force-cache' } },
    ...cloneOptions({ left, top, width, height }),
    // 保留原视口布局，让 SVG 仅栅格化选区。根滚动和内部滚动均由库恢复。
    style: { width: `${viewportWidth}px`, height: `${viewportHeight}px` },
    onCreateForeignObjectSvg(svg) {
      const view = svg.querySelector('foreignObject');
      view.setAttribute('width', viewportWidth);
      view.setAttribute('height', viewportHeight);
      view.setAttribute('x', -left);
      view.setAttribute('y', -top);
    },
  });
  let canvas;
  try {
    canvas = await domToCanvas(context);
    const data = canvas.toDataURL('image/png').split(',')[1];
    if (!data) throw new Error('画布截图编码失败');
    return { mimeType: 'image/png', data, width: canvas.width, height: canvas.height };
  } finally {
    if (canvas) canvas.width = canvas.height = 0;
    destroyContext(context);
  }
}

if (window.parent !== window && channel) {
  window.addEventListener('message', async (event) => {
    const port = event.ports[0];
    if (event.source !== window.parent || !port || event.data?.type !== 'pi-canvas:capture' || event.data.channel !== channel) return;
    try {
      port.postMessage(await capture(event.data.rect));
    } catch (error) {
      port.postMessage({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      port.close();
    }
  });
}

/*! modern-screenshot — The MIT License (MIT)
 * Copyright (c) 2021-present wxm
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
