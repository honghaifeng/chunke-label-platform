/**
 * 兼职账号正式时长上限（默认 2 小时，MAX_WORKER_FORMAL_HOURS）：
 *   - 只算“正式”批次；按有效发声时长（不含首尾静音）；
 *   - 已用 = 已提交待审 + 已通过的录音（被打回作废的不算）；
 *   - 占用 = 手里还在录的正式包里没录完句子的参考时长；
 *   - 领新包时：已用 + 占用 + 这个包的参考时长 > 上限 → 不让领，提示剩余时长；
 *   - 结算时超过上限的部分不计入（按审核通过的先后累计，到上限为止）。
 */
import type { Queryable } from './db';

export interface FormalQuota {
  capSec: number;
  /** 已提交、已通过的正式录音有效发声 */
  usedSec: number;
  /** 手里录制中的正式包还没录的句子的参考时长 */
  reservedSec: number;
  /** 还能领多少（cap − used − reserved，最低 0） */
  remainingSec: number;
}

export async function formalQuota(q: Queryable, userId: number, capSec: number): Promise<FormalQuota> {
  const r = (await q.query<{ used: number; reserved: number }>(
    `select
       (select coalesce(sum(c.voice_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id join sy_batches b on b.id = p.batch_id
         where c.recorder_id = $1 and c.status in ('pending_review', 'approved') and b.phase = '正式') as used,
       (select coalesce(sum(s.ref_duration_sec), 0) from sy_sentences s join sy_packages p on p.id = s.package_id join sy_batches b on b.id = p.batch_id
         where p.claimed_by = $1 and p.status = 'claimed' and b.phase = '正式' and s.status <> 'done') as reserved`,
    [userId],
  )).rows[0];
  const usedSec = Number(r.used) || 0;
  const reservedSec = Number(r.reserved) || 0;
  return { capSec, usedSec, reservedSec, remainingSec: Math.max(0, capSec - usedSec - reservedSec) };
}

/** 秒 → “1 小时 23 分” / “45 分 10 秒” */
export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h} 小时 ${m} 分`;
  return `${m} 分 ${s % 60} 秒`;
}

/** 结算区间内计入的时长：累计到区间末尾和区间开始前各自封顶后相减 */
export const cappedInRange = (beforeSec: number, untilEndSec: number, capSec: number) =>
  Math.max(0, Math.min(capSec, untilEndSec) - Math.min(capSec, beforeSec));
