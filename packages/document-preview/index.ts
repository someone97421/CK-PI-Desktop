import { previewKind, readParts, renderDocument, type PreviewSource } from './core';
export { previewKind, previewLimit } from './core';

const textOffsets = new Map<string, number>();

// 云端使用同源媒体流，不把文件路径交给第三方页面或服务。
export function mountPreview(container: HTMLElement, source: PreviewSource) {
  const { zh, key, name } = source;
  const controller = new AbortController();
  const { signal } = controller;
  const kind = previewKind(name);
  const view = document.createElement('div');
  view.className = 'cf-document';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const loading = zh ? '正在加载' : 'Loading';
  status.textContent = loading;
  container.replaceChildren(view, status);
  const progress = (value: number) => { status.textContent = `${loading} · ${value}%`; };
  const fail = (message: string) => { status.textContent = message; status.hidden = false; };
  async function show() {
    if (kind === 'pdf') {
      const { renderPdf } = await import('./pdf');
      signal.throwIfAborted();
      await renderPdf(view, source, signal);
    } else if (kind === 'media') {
      const media = document.createElement(/\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba)$/i.test(name) ? 'audio' : 'video');
      media.controls = true;
      media.preload = 'metadata';
      media.onerror = () => fail(zh ? '浏览器无法播放该媒体，可下载后打开。' : 'Cannot play this media. Try downloading it.');
      media.src = source.url!;
      view.append(media);
      signal.addEventListener('abort', () => {
        media.onerror = null; media.pause(); media.removeAttribute('src'); media.load();
      }, { once: true });
    } else if (kind === 'image' || kind === 'text') {
      const parts = await readParts(source, signal, progress);
      if (kind === 'image') {
        const img = new Image();
        img.alt = name;
        const url = URL.createObjectURL(new Blob(parts, { type: /\.svg$/i.test(name) ? 'image/svg+xml' : '' }));
        signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
        img.src = url;
        img.onclick = () => img.classList.toggle('cf-natural');
        view.append(img);
        await img.decode();
      } else {
        const text = document.createElement('pre');
        text.textContent = await new Blob(parts).text();
        signal.throwIfAborted();
        view.append(text);
        view.scrollTop = textOffsets.get(key) ?? 0;
        signal.addEventListener('abort', () => {
          if (textOffsets.size >= 100) textOffsets.delete(textOffsets.keys().next().value!);
          textOffsets.set(key, view.scrollTop);
        }, { once: true });
      }
    } else {
      await renderDocument(view, source, signal, progress);
    }
    status.hidden = true;
  }
  void show().catch(error => {
    if (!signal.aborted) fail(`${zh ? '无法预览' : 'Preview failed'} · ${error.message}`);
  });
  return () => { controller.abort(); view.remove(); status.remove(); };
}
