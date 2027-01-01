import { PDFDataRangeTransport } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PreviewSource } from '../../preview/core';

export function pdfRange(source: PreviewSource, fail: () => void) {
  const controller = new AbortController();
  const {signal} = controller;
  class Range extends PDFDataRangeTransport {
    override abort() { controller.abort(); }
    override requestDataRange(start: number, end: number) {
      void this.sendRange(start, end).catch(() => { if (!signal.aborted) fail(); });
    }
    private async sendRange(start: number, end: number) {
      // PDF.js 可将多个页面合成一个大区间；插件传输仍按 2 MiB 分片。
      const bytes = new Uint8Array(end - start);
      for (let offset = start; offset < end;) {
        const next = Math.min(end, offset + 2 * 1024 ** 2);
        const part = await source.read(offset, next, signal);
        if (signal.aborted) return;
        if (part.byteLength !== next - offset) throw new Error('Incomplete PDF range');
        bytes.set(part, offset - start);
        offset = next;
      }
      this.onDataRange(start, bytes);
    }
  }
  return new Range(source.size, null);
}

const pages = new Map<string, number>();
export function pagePosition(source: string | PreviewSource, page?: number) {
  if (typeof source === 'string') return 1;
  if (page !== undefined) {
    pages.delete(source.key);
    if (pages.size >= 100) pages.delete(pages.keys().next().value!);
    pages.set(source.key, page);
  }
  return pages.get(source.key) ?? 1;
}
