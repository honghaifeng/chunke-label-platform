/**
 * 甲方需求包里每个区县目录除了 *_metadata.jsonl 还有一个 xlsx（.NET 生成），里面有每句的预估时长（参考时长）。
 * 这个 xlsx 的表头和数据列是错位的（表头 duration 在 C 列，数据里时长在 A 列、原文在 D 列），所以不按列名取：
 * 每行取第一个像时长的数字，和这一行里所有文字对应起来；导入时按句子原文查。
 *
 * 甲方的预估时长规则：普通话文本（standardized_text）的汉字数 × 0.25 秒（数字、字母、标点不计）。
 * 用试录-春客11-16 全部 100 句核对过，完全一致。没有 xlsx 的需求包（如 csv 转来的）按这个规则算。
 */
import AdmZip from 'adm-zip';

const HAN = /[㐀-䶿一-鿿豈-﫿]/g;

/** 按甲方规则估算参考时长：普通话汉字数 × 0.25 秒；没有汉字返回 null */
export function estimateRefSec(mandarin: string): number | null {
  const n = (mandarin.match(HAN) ?? []).length;
  return n ? n * 0.25 : null;
}

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** 读 xlsx 第一个工作表，返回每行的单元格文字（不管列位置） */
export function readXlsxRows(bytes: Uint8Array): string[][] {
  const zip = new AdmZip(Buffer.from(bytes));
  const text = (re: RegExp) => {
    const e = zip.getEntries().find((x) => re.test(x.entryName));
    return e ? zip.readAsText(e) : '';
  };
  const shared = (text(/^xl\/sharedStrings\.xml$/i).match(/<(?:\w+:)?si>[\s\S]*?<\/(?:\w+:)?si>/g) ?? [])
    .map((si) => decode((si.match(/<(?:\w+:)?t(?:\s[^>]*)?>[^<]*<\/(?:\w+:)?t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
  const sheet = text(/^xl\/worksheets\/sheet1\.xml$/i);
  return (sheet.match(/<(?:\w+:)?row[\s>][\s\S]*?<\/(?:\w+:)?row>/g) ?? []).map((row) =>
    (row.match(/<(?:\w+:)?c[\s>][\s\S]*?<\/(?:\w+:)?c>/g) ?? []).map((c) => {
      const type = c.match(/\st="(\w+)"/)?.[1];
      if (type === 'inlineStr') return decode((c.match(/<(?:\w+:)?t(?:\s[^>]*)?>([^<]*)</)?.[1]) ?? '');
      const v = c.match(/<(?:\w+:)?v>([^<]*)</)?.[1] ?? '';
      return type === 's' ? (shared[Number(v)] ?? '') : decode(v);
    }));
}

/** 句子原文 → 参考时长（秒）。读不了的 xlsx 返回空表，不影响导入 */
export function readRefDurations(bytes: Uint8Array): Map<string, number> {
  const out = new Map<string, number>();
  let rows: string[][];
  try {
    rows = readXlsxRows(bytes);
  } catch {
    return out;
  }
  for (const cells of rows) {
    const dur = cells.map((c) => c.trim()).find((c) => /^\d+(\.\d+)?$/.test(c));
    const sec = dur === undefined ? NaN : Number(dur);
    if (!(sec > 0 && sec < 600)) continue;
    for (const c of cells) {
      const t = c.trim();
      if (t && t !== dur && !out.has(t)) out.set(t, sec);
    }
  }
  return out;
}
