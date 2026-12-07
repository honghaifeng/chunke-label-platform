/**
 * 任务包生命周期：
 *   open ──抢单──▶ claimed（限时 PACKAGE_HOURS 小时）──提交──▶ submitted（待审核）──通过──▶ approved
 *                   │  超时 / 管理员收回 / 兼职放弃                │  退回修改：回到 claimed，重新计时
 *                   ▼                                            │  作废重发：回到 open
 *                  open（包里已录的标 released，句子恢复未录）  ◀─┘
 * 兼职的“实际时长”只算 approved 的录音。
 */
import type { Db, Queryable } from './db';

export type ClaimOutcome = 'approved' | 'expired' | 'released' | 'reclaimed' | 'voided';

const rows = (r: { rows: unknown[]; rowCount?: number | null }) => r.rows.length;

/**
 * 把任务包放回池子。已录的录音保留在库里（后台可查），状态改为 released（作废重发时为 rejected），
 * 句子恢复成未录，领取记录结束。from 限定只处理这些状态的包；onlyOverdue 只处理已超时的（防止并发时误放）；
 * claimedBy 只处理这个人领着的包（兼职自己放弃时用，防止检查之后包已换了主人）。
 */
export async function reopenPackage(q: Queryable, id: number, outcome: ClaimOutcome, from: string[], onlyOverdue = false, claimedBy?: number): Promise<boolean> {
  const u = await q.query(
    `update sy_packages set status = 'open', claimed_by = null, claimed_at = null, deadline_at = null, submitted_at = null, review_note = null
      where id = $1 and status in (select value from json_each($2)) and (not $3 or deadline_at < now()) and ($4 is null or claimed_by = $4) returning id`,
    [id, from, onlyOverdue, claimedBy ?? null],
  );
  if (!rows(u)) return false;
  await q.query(`update sy_recordings set status = $2 where package_id = $1 and status in ('pending_review', 'approved')`, [id, outcome === 'voided' ? 'rejected' : 'released']);
  await q.query(`update sy_sentences set status = 'available', recording_id = null, lease_until = null where package_id = $1 and status <> 'disabled'`, [id]);
  await q.query(`update sy_package_claims set ended_at = now(), outcome = $2 where package_id = $1 and ended_at is null`, [id, outcome]);
  return true;
}

/** 超时没提交的任务包自动释放。请求里顺手调一次，另外每分钟定时跑一次 */
export async function expireOverdue(db: Db): Promise<number> {
  const due = (await db.query<{ id: number }>(`select id from sy_packages where status = 'claimed' and deadline_at < now()`)).rows;
  let n = 0;
  for (const { id } of due) if (await db.tx((q) => reopenPackage(q, id, 'expired', ['claimed'], true))) n++;
  return n;
}

/** 审核通过：包里当前有效的录音转为 approved，计入兼职实际时长 */
export async function approvePackage(q: Queryable, id: number, reviewer: number): Promise<boolean> {
  const u = await q.query(
    `update sy_packages set status = 'approved', reviewed_at = now(), reviewed_by = $2, review_note = null where id = $1 and status = 'submitted' returning id`,
    [id, reviewer],
  );
  if (!rows(u)) return false;
  await q.query(`update sy_recordings set status = 'approved' where package_id = $1 and status = 'pending_review'`, [id]);
  await q.query(`update sy_package_claims set ended_at = now(), outcome = 'approved' where package_id = $1 and ended_at is null`, [id]);
  return true;
}

/**
 * 退回修改：包回到原兼职手里重新计时。勾选的句子作废（录音标 rejected），兼职只需重录这些句子。
 */
export async function returnPackage(q: Queryable, id: number, reviewer: number, hours: number, sentenceIds: number[], note: string): Promise<number | null> {
  const u = await q.query(
    `update sy_packages set status = 'claimed', submitted_at = null, deadline_at = ts_add(now(), $3 * 3600),
            reviewed_at = now(), reviewed_by = $2, review_note = $4, returned_count = returned_count + 1
      where id = $1 and status = 'submitted' returning id`,
    [id, reviewer, hours, note],
  );
  if (!rows(u)) return null;
  if (!sentenceIds.length) return 0;
  const hit = await q.query<{ recording_id: string }>(
    `select recording_id from sy_sentences where package_id = $1 and id in (select value from json_each($2)) and status = 'done' and recording_id is not null`, [id, sentenceIds],
  );
  const recIds = hit.rows.map((r) => r.recording_id);
  await q.query(`update sy_recordings set status = 'rejected' where id in (select value from json_each($1))`, [recIds]);
  // 只退回真正录完的句子：已停用的句子不能被这里重新启用
  await q.query(`update sy_sentences set status = 'available', recording_id = null where package_id = $1 and id in (select value from json_each($2)) and status = 'done'`, [id, sentenceIds]);
  return recIds.length;
}
