/**
 * 方言文本正确率：审核员改过的“正确方言文本”（transcript）和甲方给的方言原文（raw_transcript）逐字比对。
 * 口径（业务定）：
 *   - 只比汉字、字母、数字，标点和空格不计；
 *   - 错误字数 = 把原文改成审核后文本需要的增、删、改字数（编辑距离）；
 *   - 正确率 = 1 − 错误字数 / 原文字数（低于 0 记 0）；
 *   - 一个包的正确率按全包字数汇总：1 − Σ错误字数 / Σ原文字数。
 * 同时给出“剔除了哪些字、哪些字改成了什么”，用于给甲方反馈正字问题。
 */

/** 审核通过时要求的最低正确率 */
export const MIN_TEXT_ACCURACY = 0.95;

const KEEP = /[\p{L}\p{N}]/u;

/** 只留汉字、字母、数字（按 Unicode 码点切分，生僻字的代理对不会被拆开） */
export function textChars(s: string): string[] {
  return [...(s ?? '')].filter((c) => KEEP.test(c));
}

export interface TextDiff {
  /** 原文字数（不含标点空格） */
  chars: number;
  /** 错误字数（编辑距离） */
  errors: number;
  /** 原文里被删掉的字（按原文顺序） */
  deleted: string[];
  /** 改字：[原文字, 改成] */
  replaced: Array<[string, string]>;
  /** 新增的字 */
  inserted: string[];
}

const EMPTY = (chars: number): TextDiff => ({ chars, errors: 0, deleted: [], replaced: [], inserted: [] });

/** 逐字比对原文和审核后的文本 */
export function diffText(raw: string, edited: string): TextDiff {
  const a = textChars(raw);
  const b = textChars(edited);
  if (a.join('') === b.join('')) return EMPTY(a.length);
  const n = a.length;
  const m = b.length;
  // 句子很长（异常数据）时不回溯，只给错误字数的上界，避免占太多内存
  if (n * m > 4_000_000) return { chars: n, errors: Math.max(n, m), deleted: [], replaced: [], inserted: [] };
  const w = m + 1;
  const d = new Uint32Array((n + 1) * w);
  for (let i = 0; i <= n; i++) d[i * w] = i;
  for (let j = 0; j <= m; j++) d[j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sub = d[(i - 1) * w + j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      d[i * w + j] = Math.min(sub, d[(i - 1) * w + j] + 1, d[i * w + j - 1] + 1);
    }
  }
  const out: TextDiff = { chars: n, errors: d[n * w + m], deleted: [], replaced: [], inserted: [] };
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const cur = d[i * w + j];
    if (i > 0 && j > 0 && d[(i - 1) * w + j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1) === cur) {
      if (a[i - 1] !== b[j - 1]) out.replaced.push([a[i - 1], b[j - 1]]);
      i--;
      j--;
    } else if (i > 0 && d[(i - 1) * w + j] + 1 === cur) {
      out.deleted.push(a[i - 1]);
      i--;
    } else {
      out.inserted.push(b[j - 1]);
      j--;
    }
  }
  out.deleted.reverse();
  out.replaced.reverse();
  out.inserted.reverse();
  return out;
}

/** 正确率（0～1）；原文没有字时算 1 */
export function textAccuracy(chars: number, errors: number): number {
  if (chars <= 0) return errors > 0 ? 0 : 1;
  return Math.max(0, 1 - errors / chars);
}
