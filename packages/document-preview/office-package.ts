import { Unzip, UnzipInflate, zipSync } from 'fflate';

// 与 PPTX 解析器的单项、条目数限制一致；重打包和 DOM 解析还会额外占用内存。
const limits = { entries: 4000, part: 32 << 20, total: 128 << 20, xml: 32 << 20 };
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

function cleanXml(bytes: Uint8Array, relationships: boolean): Uint8Array {
  const xml = decoder.decode(bytes);
  if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|\0/i.test(xml)) throw new Error('Invalid Office XML');
  // 普通正文保留原样；含转义、资源函数或交互动作的属性要在 XML 解码后检查。
  if (!relationships && !/&#|\\|\/\*|url\s*\(|image(?:-set)?\s*\(|hlink(?:Click|Hover)/i.test(xml)) return bytes;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid Office XML');
  for (const node of doc.querySelectorAll('*')) {
    if (relationships && node.localName === 'Relationship') {
      const target = node.getAttribute('Target') ?? '';
      if (node.getAttribute('TargetMode')?.toLowerCase() === 'external' || /[:\\]|^\s*\/\//.test(target) ||
          /\/(?:hyperlink|aFChunk|oleObject|vbaProject|control)$/i.test(node.getAttribute('Type') ?? '')) node.remove();
    } else if (/^hlink(?:Click|Hover)$/i.test(node.localName)) {
      node.remove();
    } else {
      for (const attr of Array.from(node.attributes)) {
        if (/\\|\/\*|(?:url|image|image-set)\s*\(/i.test(attr.value)) node.removeAttributeNode(attr);
      }
    }
  }
  return encoder.encode(new XMLSerializer().serializeToString(doc));
}

// 只交付重新生成的静态包，避免底层库按另一套 ZIP 目录、尺寸或路径再次解压原始输入。
export async function staticOfficePackage(bytes: Uint8Array, slides: boolean, zh: boolean, signal: AbortSignal) {
  const invalid = () => new Error(zh ? '不是有效的 Office 文档，或文件已加密' : 'Invalid or encrypted Office document');
  const tooLarge = () => new Error(zh ? '文档解压后过大，无法安全预览' : 'Document exceeds safe decompression limits');
  const files: Record<string, Uint8Array> = Object.create(null);
  const prefix = slides ? 'ppt/' : 'word/';
  let count = 0, total = 0, xmlSize = 0, pending = 0;
  const unzip = new Unzip(file => {
    if (++count > limits.entries) throw tooLarge();
    const name = file.name;
    if (name !== '[Content_Types].xml' && name !== '_rels/.rels' && !name.startsWith(prefix)) return;
    const xml = /\.(xml|rels)$/i.test(name);
    if (!xml && !(name.startsWith(`${prefix}media/`) && /\.(png|jpe?g|gif|bmp|webp|tiff?|svg)$/i.test(name))) return;
    if (files[name] || /[\\:\0]|(?:^|\/)\.{1,2}\//.test(name)) throw invalid();
    if ((file.originalSize ?? 0) > limits.part) throw tooLarge();
    const chunks: Uint8Array[] = [];
    let size = 0;
    pending++;
    file.ondata = (error, data, final) => {
      if (error) throw error;
      size += data.length;
      total += data.length;
      if (xml) xmlSize += data.length;
      if (size > limits.part || total > limits.total || xmlSize > limits.xml) throw tooLarge();
      chunks.push(data);
      if (!final) return;
      pending--;
      if (file.originalSize !== undefined && size !== file.originalSize) throw invalid();
      const part = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { part.set(chunk, at); at += chunk.length; }
      files[name] = xml ? cleanXml(part, name.endsWith('.rels')) : part;
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  // 不信任 ZIP 声明的长度。分块限制单次 inflate 峰值，按实际输出计费。
  let start = performance.now();
  for (let at = 0; at < bytes.length; at += 4096) {
    if (performance.now() - start > 24) {
      await new Promise(resolve => setTimeout(resolve, 0));
      start = performance.now();
    }
    signal.throwIfAborted();
    unzip.push(bytes.subarray(at, at + 4096), at + 4096 >= bytes.length);
  }
  if (pending || !files[slides ? 'ppt/presentation.xml' : 'word/document.xml']) throw invalid();
  return zipSync(files, { level: 0 });
}
