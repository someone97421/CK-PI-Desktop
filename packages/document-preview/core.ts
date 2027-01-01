export interface PreviewSource {
  name: string;
  key: string;
  size: number;
  zh: boolean;
  read(start: number, end: number, signal: AbortSignal): Promise<Uint8Array>;
  url?: string;
}

const limits = { text: 5, image: 20, pdf: 50, media: 200, sheet: 8, word: 50, slides: 50 };
export function previewKind(name: string): keyof typeof limits | null {
  const dot = name.lastIndexOf('.');
  if (dot < 1) return /^(dockerfile|makefile|readme|license)$/i.test(name) ? 'text' : null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (ext === 'docx') return 'word';
  if (ext === 'pptx') return 'slides';
  if (/^(xls[xm]?|xlt[xm])$/.test(ext)) return 'sheet';
  if (ext === 'pdf') return 'pdf';
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/.test(ext)) return 'image';
  if (/^(mp4|m4v|webm|mov|ogv|mkv|avi|mp3|m4a|aac|wav|ogg|oga|opus|flac|weba)$/.test(ext)) return 'media';
  if (/^(txt|md|mdx|markdown|csv|tsv|jsonl?|xml|ya?ml|toml|ini|log|sql|srt|ass|vtt|css|scss|html?|[cm]?[jt]sx?|vue|py|java|go|rs|sh|c|cpp|h|hpp|rb|php|swift|conf|dockerfile|makefile|readme|license)$/.test(ext)) return 'text';
  return null;
}
export function previewLimit(name: string) {
  const kind = previewKind(name);
  return kind ? limits[kind] * 1024 ** 2 : 0;
}

// 大文件在桥上逐块传递。媒体分片直接交给 Blob，不生成整份 base64 或拼接字符串。
export async function readParts(source: PreviewSource, signal: AbortSignal, progress: (value: number) => void) {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let start = 0; start < source.size;) {
    signal.throwIfAborted();
    const end = Math.min(source.size, start + 2 * 1024 ** 2);
    const bytes = await source.read(start, end, signal);
    signal.throwIfAborted();
    if (bytes.length !== end - start) throw new Error(source.zh ? '文件读取不完整' : 'Incomplete file');
    parts.push(bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : bytes.slice());
    start = end;
    progress(Math.floor(100 * start / source.size));
  }
  return parts;
}

export async function renderDocument(el: HTMLElement, source: PreviewSource, signal: AbortSignal, progress: (value: number) => void) {
  const parts = await readParts(source, signal, progress);
  const bytes = parts.length === 1 ? parts[0] : new Uint8Array(await new Blob(parts).arrayBuffer());
  parts.length = 0;
  const options = { name: source.name, key: source.key, zh: source.zh, signal };
  const render = previewKind(source.name) === 'sheet'
    ? (await import('./sheet')).renderSheet : (await import('./office')).renderOffice;
  signal.throwIfAborted();
  await render(el, bytes, options);
}
