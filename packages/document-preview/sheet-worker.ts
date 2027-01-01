import ExcelJS from 'exceljs';
import { read, utils, SSF } from 'xlsx';
import { prepare, SizeError } from './sheet-archive';
import { Preview, limits, type Result } from './sheet-model';

const themeKeys = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
function rgb(hex?: string) {
  return hex && /^(?:[0-9a-f]{2})?[0-9a-f]{6}$/i.test(hex) ? '#' + hex.slice(-6) : '';
}

function formatStyle(cell: ExcelJS.Cell, theme: Map<string, string>) {
  function color(value?: Partial<ExcelJS.Color>) {
    return rgb(value?.argb ?? theme.get(themeKeys[value?.theme ?? -1]));
  }
  const {font, fill, alignment, border} = cell;
  const styles: string[] = [];
  const bg = fill?.type === 'pattern' && fill.pattern !== 'none' && color(fill.fgColor);
  if (bg) styles.push(`background:${bg}`);
  const fg = color(font?.color);
  if (fg && (bg || fg !== '#000000')) styles.push(`color:${fg}`);
  else if (bg) styles.push('color:#111');
  if (font?.bold) styles.push('font-weight:bold');
  if (font?.italic) styles.push('font-style:italic');
  if (font?.underline) styles.push('text-decoration:underline');
  if (font?.strike) styles.push('text-decoration:line-through');
  if (font?.size) styles.push(`font-size:${Math.min(72, font.size)}pt`);
  if (alignment?.wrapText) styles.push('white-space:pre-wrap;overflow-wrap:anywhere');
  const align = alignment?.horizontal;
  if (align === 'left' || align === 'right' || align === 'center' || align === 'justify') styles.push(`text-align:${align}`);
  if (alignment?.vertical === 'top') styles.push('justify-content:start');
  if (alignment?.vertical === 'bottom') styles.push('justify-content:safe end');
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const line = border?.[side];
    if (!line?.style) continue;
    const width = ['thick', 'double'].includes(line.style) ? 3 : line.style.startsWith('medium') ? 2 : 1;
    const pattern = line.style === 'double' ? 'double' : line.style === 'dotted' ? 'dotted' : /dash/i.test(line.style) ? 'dashed' : 'solid';
    styles.push(`border-${side}:${width}px ${pattern} ${color(line.color) || 'currentColor'}`);
  }
  return styles.join(';');
}

function valueText(value: ExcelJS.CellValue, format: string, date1904: boolean) {
  if (value == null) return '';
  if (value instanceof Date || typeof value === 'number') {
    const serial = value instanceof Date ? value.getTime() / 86400000 + 25569 - (date1904 ? 1462 : 0) : value;
    // SSF 对部分 Excel 自定义格式不支持，此时显示原值，不丢整张表。
    try { return String(SSF.format(format || 'General', serial, {date1904})); }
    catch { return value instanceof Date ? value.toISOString() : String(value); }
  }
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map(run => run.text).join('');
    if ('error' in value) return value.error;
    if ('text' in value) return value.text;
    return valueText(value.result, format, date1904);
  }
  return typeof value === 'boolean' ? String(value).toUpperCase() : String(value);
}

async function modern(bytes: Uint8Array, preview: Preview) {
  const {archive, merges, colors} = prepare(bytes, preview);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(archive.buffer as ArrayBuffer);
  for (const source of workbook.worksheets) {
    const ranges = merges.get(source.id) ?? [];
    let rows = source.rowCount, cols = source.columnCount;
    for (const range of ranges) {
      rows = Math.max(rows, range.bottom + 1);
      cols = Math.max(cols, range.right + 1);
    }
    const sheet = preview.start(source.name, rows, cols);
    if (!sheet) break;
    for (const range of ranges) preview.merge(sheet, range);
    for (let c = 0; c < sheet.cols; c++) {
      const width = source.getColumn(c + 1).width;
      if (width) sheet.widths[c] = width * 7 + 5;
    }
    for (let r = 0; r < Math.min(sheet.rows, source.rowCount); r++) {
      const row = source.findRow(r + 1);
      if (!row) continue;
      if (row.height) sheet.heights[r] = row.height * 4 / 3;
      for (let c = 0; c < Math.min(sheet.cols, row.cellCount); c++) {
        const cell = row.findCell(c + 1);
        if (!cell) continue;
        const value = cell.value;
        const formula = cell.formula;
        const numeric = formula ? cell.result : value;
        if (!preview.add(sheet, r, c, {
          value: valueText(value, cell.numFmt, !!workbook.properties.date1904),
          formula: formula ? '=' + formula : undefined,
          number: typeof numeric === 'number' || numeric instanceof Date,
          style: formatStyle(cell, colors),
        })) return;
      }
    }
  }
}

function legacy(bytes: Uint8Array, preview: Preview) {
  const workbook = read(bytes, {type: 'array', cellStyles: true, cellHTML: false, sheetRows: limits.rows,
    sheets: Array.from({length: limits.sheets}, (_, i) => i), bookVBA: false});
  for (const name of workbook.SheetNames) {
    const source = workbook.Sheets[name];
    if (!source) { preview.book.truncated = true; continue; }
    const {e} = utils.decode_range(source['!fullref'] || source['!ref'] || 'A1');
    const sheet = preview.start(name, e.r + 1, e.c + 1);
    if (!sheet) break;
    for (const {s, e} of source['!merges'] ?? []) preview.merge(sheet, {r:s.r, c:s.c, bottom:e.r, right:e.c});
    for (let c = 0; c < sheet.cols; c++) {
      const width = source['!cols']?.[c]?.wpx;
      if (width) sheet.widths[c] = width;
    }
    for (let r = 0; r < sheet.rows; r++) {
      const height = source['!rows']?.[r]?.hpx;
      if (height) sheet.heights[r] = height;
      for (let c = 0; c < sheet.cols; c++) {
        const cell = source[utils.encode_cell({r, c})];
        if (!cell) continue;
        const bg = cell.s?.patternType === 'solid' && rgb(cell.s.fgColor?.rgb);
        if (!preview.add(sheet, r, c, {value: cell.w ?? utils.format_cell(cell), formula: cell.f ? '=' + cell.f : undefined,
          number: cell.t === 'n', style: bg ? `background:${bg};color:#111` : ''})) return;
      }
    }
  }
}

self.onmessage = async ({data}: MessageEvent<Uint8Array>) => {
  let result: Result;
  try {
    if (data.length > limits.bytes) throw new SizeError();
    const preview = new Preview();
    const signature = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
    if (signature === 0x504b0304) await modern(data, preview);
    else if (signature === 0xd0cf11e0 || (data[0] === 9 && [0, 2, 4, 8].includes(data[1]))) legacy(data, preview);
    result = preview.book.sheets.length ? preview.book : {error: 'invalid'};
  } catch (error) {
    result = {error: error instanceof SizeError ? 'size' : 'invalid'};
  }
  self.postMessage(result);
};
