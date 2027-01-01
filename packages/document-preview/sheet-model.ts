export const limits = { bytes: 8 << 20, part: 32 << 20, sheets: 8, rows: 5000, cols: 60, cells: 80000, cell: 2000, text: 2 << 20 };

export interface Cell {
  value: string;
  formula?: string;
  style?: string;
  number?: boolean;
}
export interface Range { r: number; c: number; bottom: number; right: number }
export interface Sheet {
  name: string;
  rows: number;
  cols: number;
  widths: number[];
  heights: number[];
  cells: Record<number, Cell>;
  merges: Range[];
}
export interface Book { sheets: Sheet[]; truncated: boolean }
export type Result = Book | { error: 'size' | 'invalid' };
export const index = (r: number, c: number) => r * limits.cols + c;
export const display = (cell: Cell | undefined, formulas: boolean) =>
  (formulas && cell?.formula) || cell?.value || cell?.formula || '';
export const column = (c: number) => (c >= 26 ? String.fromCharCode(64 + Math.floor(c / 26)) : '') + String.fromCharCode(65 + c % 26);

// 行、单元格和文本预算在工作簿内共享；公式与缓存值都占用文本预算。
export class Preview {
  book: Book = { sheets: [], truncated: false };
  rows = limits.rows;
  cells = limits.cells;
  text = limits.text;

  start(name: string, rows: number, cols: number): Sheet | undefined {
    if (!this.rows || !this.cells || !this.text || this.book.sheets.length >= limits.sheets) {
      this.book.truncated = true;
      return;
    }
    if (rows > this.rows || cols > limits.cols) this.book.truncated = true;
    const sheet: Sheet = {
      name: name.slice(0, limits.cell), rows: Math.max(1, Math.min(rows, this.rows)), cols: Math.max(1, Math.min(cols, limits.cols)),
      widths: [], heights: [], cells: {}, merges: [],
    };
    this.rows -= sheet.rows;
    this.book.sheets.push(sheet);
    return sheet;
  }

  add(sheet: Sheet, r: number, c: number, cell: Cell) {
    if (!this.cells || !this.text) {
      this.book.truncated = true;
      return false;
    }
    this.cells--;
    cell.value = this.clip(cell.value);
    if (cell.formula) cell.formula = this.clip(cell.formula);
    sheet.cells[index(r, c)] = cell;
    return true;
  }

  private clip(value: string) {
    const length = Math.min(this.text, limits.cell, value.length);
    if (length < value.length) this.book.truncated = true;
    this.text -= length;
    return value.slice(0, length);
  }

  private mergeArea = limits.rows * limits.cols;

  merge(sheet: Sheet, {r, c, bottom, right}: Range) {
    if (bottom >= sheet.rows || right >= sheet.cols) this.book.truncated = true;
    if (r < 0 || c < 0 || r >= sheet.rows || c >= sheet.cols) return;
    bottom = Math.min(sheet.rows - 1, bottom);
    right = Math.min(sheet.cols - 1, right);
    if (bottom < r || right < c || (bottom === r && right === c)) return;
    // 有效合并范围不重叠，展开总量不能超过整张预览网格。
    const size = (bottom - r + 1) * (right - c + 1);
    if (size > this.mergeArea) { this.book.truncated = true; return; }
    this.mergeArea -= size;
    sheet.merges.push({r, c, bottom, right});
  }
}
