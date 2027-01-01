// 构建时放到上游 views-src/src/components，保留原有图片、媒体和 PDF 查看器。
import { useLayoutEffect, useRef, useState } from 'react';
import { readParts, renderDocument, type PreviewSource } from '../../preview/core';
import { invoke } from '../lib/bridge';
import { isExternalPath } from '../lib/hostOpen';
import { baseNameOf } from '../lib/format';
import type { OpenFile } from '../lib/openFile';
import type { T } from '../i18n';
import { ImageView } from './ImageView';
import { MediaPlayer } from './MediaPlayer';
import { PdfView } from './PdfView';

export type Asset = { kind: 'asset'; path: string; size: number; mtimeMs: number; readOnly: true;
  preview: { kind: 'word' | 'slides' | 'sheet' | 'pdf' | 'image' | 'media'; mime?: string } };

type Props = { file: OpenFile; workspacePath?: string; root?: string; locale: 'zh' | 'en'; t: T };

export function useReadingMode(path?: string) {
  const [target, setTarget] = useState<string>();
  const expanded = !!path && target === path;
  useLayoutEffect(() => {
    const keyboard = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || document.fullscreenElement) return;
      if (expanded && e.key === 'Escape') {
        e.preventDefault();
        setTarget(undefined);
      } else if (e.key === ' ' && e.target instanceof HTMLElement) {
        const row = e.target.closest<HTMLElement>('[role="treeitem"][data-path]:not([aria-expanded])');
        if (row) setTarget(expanded ? undefined : row.dataset.path);
      }
    };
    window.addEventListener('keydown', keyboard, true);
    return () => window.removeEventListener('keydown', keyboard, true);
  }, [expanded]);
  useLayoutEffect(() => {
    if (target !== path) setTarget(undefined);
  }, [path]);
  return {expanded, toggle: () => setTarget(expanded ? undefined : path)};
}

function makeSource(file: OpenFile, root: string | undefined, workspacePath: string | undefined, zh: boolean): PreviewSource {
  const { path, size, mtimeMs } = file;
  const external = isExternalPath(path);
  return {
    name: baseNameOf(path), key: JSON.stringify([workspacePath, root, path]), size, zh,
    async read(start, end, signal) {
      signal.throwIfAborted();
      const result = await invoke<{ok: true; data: string} | {ok: false; message: string}>('fm.previewRange', {
        workspacePath, path, external, mimeType: file.preview?.mime, start, end, size, mtimeMs,
      });
      signal.throwIfAborted();
      if (!result.ok) throw new Error(result.message);
      const raw = atob(result.data);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    },
  };
}

export function AssetPreview({ file, root, workspacePath, locale, t }: Props) {
  const zh = locale === 'zh';
  const [source] = useState(() => makeSource(file, root, workspacePath, zh));
  const [url, setUrl] = useState('');
  const [progress, setProgress] = useState<number | null>(0);
  const [error, setError] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const { kind, mime } = file.preview!;
  const { name, size } = source;
  useLayoutEffect(() => {
    if (kind === 'pdf') return;
    const controller = new AbortController();
    const {signal} = controller;
    let objectUrl: string | undefined;
    const load = async () => {
      if (kind === 'image' || kind === 'media') {
        const chunks = await readParts(source, signal, setProgress);
        signal.throwIfAborted();
        objectUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
        setUrl(objectUrl);
      } else {
        await renderDocument(host.current!, source, signal, setProgress);
      }
      if (!signal.aborted) setProgress(null);
    };
    void load().catch(e => { if (!signal.aborted) setError(e.message); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [source, kind, mime]);
  return <section className="fm-asset" aria-label={name}>
    <style>{`
      .fm-asset + .fm-editor-pane{display:none}
      .fm-asset{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--surface);color:var(--fg);--dp-fg:var(--fg);--dp-bg:var(--surface);--dp-muted:var(--muted);--dp-line:var(--border);--dp-accent:var(--accent)}
      .fm-asset-body{position:relative;flex:1;min-height:0;overflow:hidden;user-select:text}
      .fm-asset-status{position:absolute;left:10%;right:10%;top:45%;text-align:center;font-size:13px;color:var(--muted);overflow-wrap:anywhere}
    `}</style>
    <div className="fm-asset-body">
      {kind === 'pdf' ? <PdfView src={source} name={name} size={size} locale={locale} t={t}/> :
        kind === 'image' || kind === 'media' ? url && (kind === 'image' ? <ImageView src={url} name={name} size={size} t={t}/> :
          <MediaPlayer src={url} name={name} mime={mime!} size={size} t={t}/>) : <div ref={host} style={{height:'100%'}}/>}
      {kind !== 'pdf' && progress !== null && <div className="fm-asset-status" role="status">{error ? `${zh ? '预览失败' : 'Preview failed'} · ${error}` : `${zh ? '正在加载' : 'Loading'} · ${progress}%`}</div>}
    </div>
  </section>;
}
