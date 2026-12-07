/**
 * 读取上传的表格：.xlsx 或 .csv（UTF-8 或 GBK；Excel 另存的中文 CSV 常是 GBK）。
 * 返回表头和数据行，单元格一律转成去掉首尾空白的字符串。
 */
import ExcelJS from 'exceljs';

export interface Table {
  headers: string[];
  rows: string[][];
  sheetName: string;
}

export class TableError extends Error {}

const MAX_ROWS = 200_000;

export async function parseTable(bytes: Uint8Array, filename: string): Promise<Table> {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.txt')) return parseCsv(decodeText(bytes));
  if (lower.endsWith('.xlsx')) return parseXlsx(bytes);
  if (lower.endsWith('.xls')) throw new TableError('不支持旧版 .xls，请在 Excel 里另存为 .xlsx');
  throw new TableError('只支持 .xlsx 或 .csv 文件');
}

/** 读取全部有数据的工作表（正字表批量导入：一个 xlsx 里每个方言一个工作表）；CSV 只有一张 */
export async function parseTables(bytes: Uint8Array, filename: string): Promise<Table[]> {
  if (!filename.toLowerCase().endsWith('.xlsx')) return [await parseTable(bytes, filename)];
  const wb = await loadXlsx(bytes);
  const out: Table[] = [];
  for (const ws of wb.worksheets) {
    if (ws.actualRowCount < 2) continue;
    out.push(finish(sheetRows(ws), ws.name));
  }
  if (!out.length) throw new TableError('表格是空的');
  return out;
}

async function loadXlsx(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as never);
  } catch {
    throw new TableError('无法读取这个 Excel 文件，请确认是 .xlsx 格式');
  }
  return wb;
}

function sheetRows(ws: ExcelJS.Worksheet): string[][] {
  const all: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals: string[] = [];
    for (let c = 1; c <= ws.actualColumnCount; c++) vals.push(cellText(row.getCell(c).value));
    all.push(vals);
  });
  return all;
}

async function parseXlsx(bytes: Uint8Array): Promise<Table> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as never);
  } catch {
    throw new TableError('无法读取这个 Excel 文件，请确认是 .xlsx 格式');
  }
  // 取第一个有数据的工作表
  const ws = wb.worksheets.find((w) => w.actualRowCount > 0);
  if (!ws) throw new TableError('表格是空的');
  const all: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals: string[] = [];
    for (let c = 1; c <= ws.actualColumnCount; c++) vals.push(cellText(row.getCell(c).value));
    all.push(vals);
  });
  return finish(all, ws.name);
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((t) => t.text).join('').trim();
    if ('text' in v && typeof v.text === 'string') return v.text.trim();
    if ('result' in v) return cellText(v.result as ExcelJS.CellValue);
  }
  return String(v).trim();
}

/** 先按 UTF-8 解，出现替换字符就改用 GBK */
export function decodeText(bytes: Uint8Array): string {
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  const utf8 = new TextDecoder('utf-8').decode(bytes.subarray(start));
  if (!utf8.includes('�')) return utf8;
  try {
    return new TextDecoder('gbk').decode(bytes);
  } catch {
    return utf8;
  }
}

/** RFC 4180 CSV：支持引号、引号内的逗号和换行、"" 转义 */
export function parseCsv(text: string): Table {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === ',') { row.push(cell.trim()); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell.trim()); rows.push(row); }
  return finish(rows, 'csv');
}

function finish(all: string[][], sheetName: string): Table {
  const nonEmpty = all.filter((r) => r.some((c) => c !== ''));
  if (nonEmpty.length < 2) throw new TableError('表格至少要有表头和一行数据');
  if (nonEmpty.length > MAX_ROWS + 1) throw new TableError(`一次最多导入 ${MAX_ROWS} 行`);
  const headers = nonEmpty[0].map((h, i) => h || `第${i + 1}列`);
  const width = headers.length;
  const rows = nonEmpty.slice(1).map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  return { headers, rows, sheetName };
}

/**
 * 按表头猜列：candidates 里任意一个关键词出现在表头里就算命中，先精确后包含。
 * 返回列下标，找不到为 -1。
 */
export function guessColumn(headers: string[], candidates: string[]): number {
  const norm = headers.map((h) => h.replace(/\s/g, ''));
  for (const c of candidates) {
    const i = norm.findIndex((h) => h === c);
    if (i >= 0) return i;
  }
  for (const c of candidates) {
    const i = norm.findIndex((h) => h.includes(c));
    if (i >= 0) return i;
  }
  return -1;
}

/** Excel 列号 E → 4 */
export function columnLetterIndex(letter: string): number {
  let n = 0;
  for (const ch of letter.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
