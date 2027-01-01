import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import ExcelJS from 'exceljs';
import { utils, write } from 'xlsx';
import { zipSync, unzipSync, strFromU8, strToU8 } from 'fflate';

const {outputFiles} = await build({absWorkingDir: import.meta.dirname, entryPoints: ['sheet-worker.ts'], bundle: true, platform: 'browser', write: false});
async function preview(input) {
  let result;
  const scope = {TextDecoder, TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval, Uint8Array, ArrayBuffer, DataView, postMessage(data) { result = structuredClone(data); }};
  scope.importScripts = () => assert.fail('不应加载外部脚本');
  scope.self = scope;
  runInNewContext(outputFiles[0].text, scope);
  await scope.onmessage({data: new Uint8Array(input)});
  return result;
}

test('浏览器 Worker：带宏的多表只取静态数据，保留公式、值、样式、尺寸和合并', async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('明细');
  sheet.addRow([0.35, {formula:'A1*2', result:0.7}, new Date('2024-01-02T00:00:00Z')]);
  sheet.getCell('A1').numFmt = '0.00%';
  sheet.getCell('C1').numFmt = 'yyyy-mm-dd';
  sheet.getCell('A1').fill = {type:'pattern', pattern:'solid', fgColor:{argb:'FFFF0000'}};
  sheet.getCell('A1').border = {left:{style:'double'}};
  sheet.getRow(1).height = 30;
  sheet.getColumn(1).width = 20;
  sheet.mergeCells('A2:B3');
  sheet.getCell('A2').value = '<b>文本</b>';
  book.addWorksheet('第二页').addRow(['测试']);
  const files = unzipSync(new Uint8Array(await book.xlsx.writeBuffer()));
  files['xl/vbaProject.bin'] = new Uint8Array([1,2,3]);
  const data = await preview(zipSync(files));
  assert.equal(data.truncated, false);
  const [first, second] = data.sheets;
  assert.equal(second.name, '第二页');
  assert.equal(first.cells[0].value, '35.00%');
  assert.match(first.cells[0].style, /background:#FF0000/);
  assert.match(first.cells[0].style, /border-left:3px double/);
  assert.equal(first.cells[1].formula, '=A1*2');
  assert.equal(first.cells[1].value, '0.7');
  assert.equal(first.cells[2].value, '2024-01-02');
  assert.equal(first.cells[60].value, '<b>文本</b>');
  assert.equal(first.heights[0], 40);
  assert.equal(first.widths[0], 145);
  assert.deepEqual(first.merges, [{r:1, c:0, bottom:2, right:1}]);
});

test('XLS：读 BIFF8 数据和数字格式', async () => {
  const sheet = utils.aoa_to_sheet([['旧版', 1.25]]);
  sheet.B1.z = '0.0%';
  const book = utils.book_new();
  utils.book_append_sheet(book, sheet, '一');
  const data = await preview(write(book, {bookType:'xls', type:'array'}));
  assert.equal(data.sheets[0].cells[0].value, '旧版');
  assert.equal(data.sheets[0].cells[1].value, '125.0%');
});

test('跨工作表共享行预算，裁剪超宽列与过长内容', async () => {
  const book = new ExcelJS.Workbook();
  const first = book.addWorksheet('一');
  first.getCell('A4999').value = '字'.repeat(2100);
  first.getCell('BI4999').value = '超宽';
  const second = book.addWorksheet('二');
  second.addRow(['可见']);
  second.addRow(['不可见']);
  const data = await preview(await book.xlsx.writeBuffer());
  assert.equal(data.truncated, true);
  assert.equal(data.sheets[0].cols, 1);
  assert.equal(data.sheets[0].cells[4998 * 60].value.length, 2000);
  assert.equal(data.sheets[1].rows, 1);
});

test('拒绝超限输入、解压部件和无效数据', async () => {
  assert.equal((await preview(new Uint8Array((8 << 20) + 1))).error, 'size');
  assert.equal((await preview(zipSync({'xl/styles.xml': new Uint8Array((32 << 20) + 1)}))).error, 'size');
  assert.equal((await preview([0,1,2,3])).error, 'invalid');
});

test('只输出前八张工作表，空表仍可切换', async () => {
  const book = new ExcelJS.Workbook();
  for (let i = 0; i < 9; i++) book.addWorksheet(`表${i}`);
  const data = await preview(await book.xlsx.writeBuffer());
  assert.equal(data.sheets.length, 8);
  assert.equal(data.sheets[7].name, '表7');
  assert.equal(data.truncated, true);
});

async function rowsPreview(rows) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('表格').addRow([1]);
  const files = unzipSync(new Uint8Array(await book.xlsx.writeBuffer()));
  const path = 'xl/worksheets/sheet1.xml';
  files[path] = strToU8(strFromU8(files[path]).replace(/<sheetData>.*?<\/sheetData>/s, `<sheetData>${rows}</sheetData>`));
  return preview(zipSync(files));
}

test('省略行号时延续上一行，包括空行与显式跳行', async () => {
  const result = await rowsPreview('<row/><row r="3"><c r="B3"><v>3</v></c></row><row><c r="A4"><v>4</v></c></row>');
  assert.equal(result.truncated, false);
  assert.equal(result.sheets[0].cells[180].value, '4');
});

test('省略列号时延续上一格，每行重置，空格仍占位', async () => {
  const result = await rowsPreview('<row r="1"><c/><c><v>2</v></c><c r="D1"/><c><v>5</v></c></row><row r="2"><c><v>6</v></c></row>');
  assert.equal(result.truncated, false);
  const {cells} = result.sheets[0];
  assert.deepEqual([cells[1].value, cells[4].value, cells[60].value], ['2', '5', '6']);
});

test('省略坐标不绕过 60 列与 5000 行限制', async () => {
  const result = await rowsPreview('<row r="5000"><c r="BH5000"><v>1</v></c><c><v>2</v></c></row><row><c><v>3</v></c></row>');
  assert.equal(result.truncated, true);
  assert.deepEqual(Object.keys(result.sheets[0].cells), ['299999']);
});

test('按工作簿关系读取 ./ 相对路径与自定义工作表文件名', async () => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('甲').addRow([11]);
  book.addWorksheet('乙').addRow([22]);
  const files = unzipSync(new Uint8Array(await book.xlsx.writeBuffer()));
  const rels = 'xl/_rels/workbook.xml.rels';
  files[rels] = strToU8(strFromU8(files[rels]).replace('worksheets/sheet1.xml', './worksheets/sheet1.xml').replace('worksheets/sheet2.xml', '/xl/worksheets/report.xml'));
  files['[Content_Types].xml'] = strToU8(strFromU8(files['[Content_Types].xml']).replace('sheet2.xml', 'report.xml'));
  files['xl/worksheets/report.xml'] = files['xl/worksheets/sheet2.xml'];
  delete files['xl/worksheets/sheet2.xml'];
  const result = await preview(zipSync(files));
  assert.equal(result.truncated, false);
  assert.deepEqual(result.sheets.map(s => [s.name, s.cells[0].value]), [['甲', '11'], ['乙', '22']]);
});
