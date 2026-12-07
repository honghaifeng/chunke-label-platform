/**
 * 任务包的方言文本正确率：包里当前有效录音的“正确方言文本”和甲方原文逐字比对（口径见 shared/textDiff.ts）。
 * 只在审核后改过字的录音上做比对（没改过的直接按原文字数、0 错计），一个批次几万句也很快。
 */
import { diffText, textAccuracy, textChars } from '@shiyin/shared';
import type { Queryable } from './db';

export interface PackageTextStats {
  /** 原文总字数（不含标点空格） */
  textChars: number;
  /** 错误字数 */
  textErrors: number;
  /** 正确率 0～1（没有录音时为 null） */
  textAccuracy: number | null;
}

const CURRENT = `('pending_review', 'approved')`;

export async function packageTextStats(q: Queryable, packageIds: number[]): Promise<Map<number, PackageTextStats>> {
  const out = new Map<number, PackageTextStats>();
  if (!packageIds.length) return out;
  const rows = (await q.query<{ package_id: number; raw: string; transcript: string }>(
    `select c.package_id, s.text_dialect as raw, c.transcript
       from sy_recordings c join sy_sentences s on s.id = c.sentence_id
      where c.package_id in (select value from json_each($1)) and c.status in ${CURRENT}`,
    [packageIds],
  )).rows;
  const acc = new Map<number, { chars: number; errors: number; n: number }>();
  for (const r of rows) {
    const a = acc.get(r.package_id) ?? { chars: 0, errors: 0, n: 0 };
    if (r.raw === r.transcript) a.chars += textChars(r.raw).length;
    else {
      const d = diffText(r.raw, r.transcript);
      a.chars += d.chars;
      a.errors += d.errors;
    }
    a.n++;
    acc.set(r.package_id, a);
  }
  for (const id of packageIds) {
    const a = acc.get(id);
    out.set(id, a ? { textChars: a.chars, textErrors: a.errors, textAccuracy: textAccuracy(a.chars, a.errors) } : { textChars: 0, textErrors: 0, textAccuracy: null });
  }
  return out;
}

/** 给一组任务包行补上正确率字段 */
export async function withTextStats<T extends { id: number }>(q: Queryable, rows: T[]): Promise<Array<T & PackageTextStats>> {
  const m = await packageTextStats(q, rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, ...(m.get(r.id) ?? { textChars: 0, textErrors: 0, textAccuracy: null }) }));
}
