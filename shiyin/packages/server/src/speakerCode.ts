/**
 * 发音人编号（交付 speaker_id、文件名里的 spk001）：全局唯一、一人一号、分配后不变。
 * 同一个兼职在多个区县都有发音人记录时共用一个编号；新的人取全局最大号 + 1
 * （SQLite 写事务是 BEGIN IMMEDIATE 整库加锁，取号和插入在同一事务里，不会并发重号）。
 */
import type { Queryable } from './db';

export const formatSpeakerCode = (n: number) => `spk${String(n).padStart(3, '0')}`;

export async function nextSpeakerCode(q: Queryable, userId: number | null): Promise<string> {
  if (userId) {
    const own = (await q.query<{ code: string }>('select code from sy_speakers where user_id = $1 order by id limit 1', [userId])).rows[0];
    if (own) return own.code;
  }
  const n = (await q.query<{ n: number }>(
    `select coalesce(max(cast(substr(code, 4) as integer)), 0) as n from sy_speakers where code like 'spk%'`,
  )).rows[0].n;
  return formatSpeakerCode(Number(n) + 1);
}
