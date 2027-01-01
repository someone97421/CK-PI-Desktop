import { Unzip, UnzipInflate, zipSync, strFromU8, strToU8 } from 'fflate';
import { utils } from 'xlsx';
import { limits, type Preview, type Range } from './sheet-model';

export class SizeError extends Error {}

// 不把原压缩包交给 ExcelJS：只展开表格数据，不加载媒体、宏、外链或嵌入对象。
// 分块推送，按真实解压字节计费，不信任 ZIP 声明的原始长度。
function parts(bytes: Uint8Array, accept: (name: string) => boolean, budget: { total: number }) {
  const files: Record<string, Uint8Array> = Object.create(null);
  let pending = 0;
  const archive = new Unzip(file => {
    if (!accept(file.name)) return;
    if ((file.originalSize ?? 0) > limits.part) throw new SizeError();
    pending++;
    const chunks: Uint8Array[] = [];
    let length = 0;
    file.ondata = (error, chunk, final) => {
      if (error) throw error;
      length += chunk.length;
      budget.total += chunk.length;
      if (length > limits.part || budget.total > 2 * limits.part) throw new SizeError();
      chunks.push(chunk);
      if (final) {
        if (file.originalSize !== undefined && length !== file.originalSize) throw new Error('Incomplete ZIP part');
        pending--;
        const result = new Uint8Array(length);
        let offset = 0;
        for (const data of chunks) {
          result.set(data, offset);
          offset += data.length;
        }
        files[file.name] = result;
      }
    };
    file.start();
  });
  archive.register(UnzipInflate);
  for (let i = 0; i < bytes.length; i += 4096) archive.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length);
  if (pending) throw new Error('Incomplete ZIP');
  return files;
}

function attr(tag: string, name: string) {
  return new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`).exec(tag)?.[1] ?? '';
}

export function prepare(bytes: Uint8Array, preview: Preview) {
  // ZIP 内的工作表可以排在关系表之前。先读元数据，再按关系选择工作表，共用解压预算。
  const budget = {total: 0};
  const files = parts(bytes, name => /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|sharedStrings\.xml|theme\/theme1\.xml)$/.test(name), budget);
  const workbook = strFromU8(files['xl/workbook.xml']);
  const rels = new Map<string, string>();
  for (const [tag] of strFromU8(files['xl/_rels/workbook.xml.rels']).matchAll(/<Relationship\s[^>]*>/g)) {
    if (!attr(tag, 'Type').endsWith('/worksheet') || attr(tag, 'TargetMode') === 'External') continue;
    const target = attr(tag, 'Target').replace(/&amp;/g, '&');
    if (!target.endsWith('.xml') || /[:\\]|^\/\//.test(target)) continue;
    const segments = target.startsWith('/') ? [] : ['xl'];
    for (const part of target.split('/')) {
      if (part === '..') segments.pop();
      else if (part && part !== '.') segments.push(part);
    }
    rels.set(attr(tag, 'Id'), segments.join('/'));
  }
  const paths = new Set(rels.values());
  const worksheets = parts(bytes, name => paths.has(name), budget);
  const links: string[] = [];
  const merges = new Map<number, Range[]>();
  let rows = limits.rows, cells = limits.cells, mergeCount = 0;
  const tags: string[] = [];
  const output: Record<string, Uint8Array> = {};
  for (const name of ['xl/styles.xml', 'xl/sharedStrings.xml']) {
    if (files[name]) output[name] = files[name];
  }
  for (const [tag] of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    const path = rels.get(attr(tag, 'r:id'));
    if (!path || !worksheets[path]) continue;
    if (tags.length === limits.sheets || !rows || !cells) {
      preview.book.truncated = true;
      break;
    }
    const id = tags.length + 1;
    // ExcelJS 仅识别 worksheets/sheetN.xml，重打包时同步改写关系和部件名。
    tags.push(tag.replace(/\bsheetId\s*=\s*["']\d+["']/, `sheetId="${id}"`).replace(/\br:id\s*=\s*["'][^"']+["']/, `r:id="rId${id}"`).replace(/\s*\/?>$/, '/>'));
    links.push(`<Relationship Id="rId${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${id}.xml"/>`);
    const xml = strFromU8(worksheets[path]);
    delete worksheets[path];
    // ExcelJS 会展开合并区域，并把定义名称、数据校验等范围逐格实例化。
    // 仅保留列、行数据，合并单独裁剪为矩形。
    const ranges: Range[] = [];
    merges.set(id, ranges);
    for (const [merge] of xml.matchAll(/<mergeCell\s[^>]*>/g)) {
      if (++mergeCount > limits.cells) { preview.book.truncated = true; break; }
      const {s, e} = utils.decode_range(attr(merge, 'ref'));
      ranges.push({r: s.r, c: s.c, bottom: e.r, right: e.c});
    }
    const columns: string[] = [];
    for (const [col] of xml.matchAll(/<col\s[^>]*>/g)) {
      const min = Number(attr(col, 'min')), max = Math.min(Number(attr(col, 'max')), limits.cols);
      if (min < 1 || max < min || !Number.isInteger(min) || !Number.isInteger(max) || columns.length >= limits.cols) continue;
      columns.push(`<col min="${min}" max="${max}" width="${Number(attr(col, 'width'))}" style="${Number(attr(col, 'style'))}"/>`);
    }
    const data: string[] = [];
    let last = 0;
    for (const match of xml.matchAll(/<row\b[^>]*>/g)) {
      const row = match[0];
      const rowRef = attr(row, 'r');
      const rowNo = rowRef ? Number(rowRef) : last + 1;
      if (!Number.isInteger(rowNo) || rowNo <= last) throw new Error('Invalid row');
      if (rowNo > rows || !cells) { preview.book.truncated = true; break; }
      last = rowNo;
      data.push(rowRef ? row : row.replace('<row', `<row r="${rowNo}"`));
      if (row.endsWith('/>')) continue;
      const start = match.index!;
      const end = xml.indexOf('</row>', start + row.length);
      if (end < 0) throw new Error('Invalid row');
      let nextColumn = 0;
      for (const [cell] of xml.slice(start + row.length, end).matchAll(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g)) {
        if (!cells) { preview.book.truncated = true; break; }
        const address = attr(cell.slice(0, cell.indexOf('>') + 1), 'r');
        const ref = address ? utils.decode_cell(address) : {r: rowNo - 1, c: nextColumn};
        nextColumn = ref.c + 1;
        if (ref.c < 0 || ref.c >= limits.cols || ref.r !== rowNo - 1) { preview.book.truncated = true; continue; }
        data.push(address ? cell : cell.replace('<c', `<c r="${utils.encode_cell(ref)}"`));
        cells--;
      }
      data.push('</row>');
    }
    rows -= Math.max(1, last);
    output[`xl/worksheets/sheet${id}.xml`] = strToU8(`<worksheet><cols>${columns.join('')}</cols><sheetData>${data.join('')}</sheetData></worksheet>`);
  }
  const props = workbook.match(/<workbookPr\b[^>]*>/)?.[0].replace(/\s*\/?>$/, '/>') ?? '';
  output['xl/workbook.xml'] = strToU8(`<workbook>${props}<sheets>${tags.join('')}</sheets></workbook>`);
  output['xl/_rels/workbook.xml.rels'] = strToU8(`<Relationships>${links.join('')}</Relationships>`);
  const theme = files['xl/theme/theme1.xml'];
  const colors = new Map<string, string>();
  if (theme) {
    for (const [, key, hex] of strFromU8(theme).matchAll(/<a:(dk[12]|lt[12]|accent[1-6]|hlink|folHlink)>\s*<a:(?:srgbClr|sysClr)\b[^>]*?(?:lastClr|val)="([a-fA-F\d]{6})"/g)) colors.set(key, hex);
  }
  return { archive: zipSync(output, {level: 0}), merges, colors };
}
