/**
 * 任务包生命周期：
 *   open ──抢单──▶ claimed（限时 PACKAGE_HOURS 小时）──提交──▶ submitted（待审核）──通过──▶ approved
 *                   │  超时 / 管理员收回 / 兼职放弃                │  退回修改：回到 claimed，不计时
 *                   ▼                                            │  作废重发：回到 open
 *                  open（包里已录的标 released，句子恢复未录）  ◀─┘
 * 兼职的“实际时长”只算 approved 的录音。
 */
import { MIN_TEXT_ACCURACY, REVIEW_TAGS } from '@shiyin/shared';
import { audit } from './audit';
import type { Db, Queryable } from './db';
import { syncPackageToLabel } from './labelBridge';
import { packageTextStats } from './textStats';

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

/** 审核操作失败：status 为 HTTP 状态码，extra 合并进响应体（如 { code: 'exported', exported: 3 }） */
export class LifeError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface ReturnInput {
  sentenceIds: number[];
  note: string;
  /** 每句的问题标签：{ [sentenceId]: string[] } */
  tags?: Record<string, string[]>;
  /** 包里有已导出的录音时，确认后带 force 才能打回 */
  force?: boolean;
}

export interface ReturnResult {
  /** 作废（需重录）的录音条数 */
  rejected: number;
  /** 打回前的状态：submitted / approved */
  from: string;
  /** 包里已导出过的录音条数（只有从 approved 打回时才统计） */
  exported: number;
}

/**
 * 退回修改：包回到原兼职手里，不设截止时间（不会超时释放，等他重录）。勾选的句子作废（录音标 rejected，写上问题标签），兼职只需重录这些句子。
 * 待审核（submitted）和已通过（approved）的包都能打回。从 approved 打回时：
 *   - 没勾选的句子录音从 approved 改回 pending_review，重新提交后再审；
 *   - 重新打开这个兼职最后一条领取记录（清掉 ended_at、outcome）；
 *   - 包里有已导出的录音（sample_no 或 exported_at 非空）时，没带 force 抛 409 exported。
 * 原兼职已停用（或包上没有领取人）时拒绝，提示改用作废重发。
 * 必须在事务里调用：SQLite 写事务是 BEGIN IMMEDIATE（整库写锁），不需要 PG 的 for update。
 * 已推到标注平台的录音（sy_label_tasks）不动；重新审核通过时 labelBridge 只补推还没推过的录音。
 */
export async function returnPackage(q: Queryable, id: number, reviewer: number, _hours: number, input: ReturnInput): Promise<ReturnResult> {
  // 原兼职是否还能用：拾音里没停用、平台账号也没停用（与登录的判断一致）
  const pkg = (await q.query<{ status: string; claimed_by: number | null; active: number | null }>(
    `select p.status, p.claimed_by, (u.active and u.platform_status in ('active', 'shiyin')) as active
       from sy_packages p left join sy_users u on u.id = p.claimed_by where p.id = $1`, [id],
  )).rows[0];
  if (!pkg) throw new LifeError(404, '任务包不存在');
  if (pkg.status !== 'submitted' && pkg.status !== 'approved') throw new LifeError(409, '只能退回“待审核”或“已通过”的任务包');
  if (!pkg.claimed_by || !pkg.active) throw new LifeError(409, '原兼职已停用，不能退回给他重录，请改用“作废重发”');
  const from = pkg.status;
  let exported = 0;
  if (from === 'approved') {
    exported = (await q.query<{ n: number }>(
      `select count(*) as n from sy_recordings where package_id = $1 and status in ('pending_review', 'approved')
          and (sample_no is not null or exported_at is not null)`, [id],
    )).rows[0].n;
    if (exported && !input.force) throw new LifeError(409, `这个任务包里已有 ${exported} 条录音导出过`, { code: 'exported', exported });
  }
  const u = await q.query(
    `update sy_packages set status = 'claimed', submitted_at = null, deadline_at = null,
            reviewed_at = now(), reviewed_by = $2, review_note = $3, returned_count = returned_count + 1
      where id = $1 and status = $4 returning id`,
    [id, reviewer, input.note, from],
  );
  if (!rows(u)) throw new LifeError(409, '任务包状态已变化，请刷新后重试');
  if (from === 'approved') {
    // 包回到原兼职手里：重新打开他最后一条领取记录
    await q.query(
      `update sy_package_claims set ended_at = null, outcome = null
        where id = (select id from sy_package_claims where package_id = $1 and user_id = $2 order by claimed_at desc, id desc limit 1)`,
      [id, pkg.claimed_by],
    );
  }
  let rejected = 0;
  if (input.sentenceIds.length) {
    const hit = await q.query<{ id: number; recording_id: string }>(
      `select id, recording_id from sy_sentences where package_id = $1 and id in (select value from json_each($2)) and status = 'done' and recording_id is not null`,
      [id, input.sentenceIds],
    );
    for (const h of hit.rows) {
      const tags = (input.tags?.[String(h.id)] ?? []).filter((t) => typeof t === 'string').slice(0, 20);
      // review_tags 存 JSON 文本
      await q.query(`update sy_recordings set status = 'rejected', review_tags = $2 where id = $1`, [h.recording_id, JSON.stringify(tags)]);
    }
    rejected = hit.rows.length;
    // 只退回真正录完的句子：已停用的句子不能被这里重新启用
    await q.query(
      `update sy_sentences set status = 'available', recording_id = null where package_id = $1 and id in (select value from json_each($2)) and status = 'done'`,
      [id, input.sentenceIds],
    );
  }
  // 已通过的录音改回待审核：重新提交后再审
  if (from === 'approved') await q.query(`update sy_recordings set status = 'pending_review' where package_id = $1 and status = 'approved'`, [id]);
  return { rejected, from, exported };
}

// ---------- 审核操作（batches.ts 管理员接口、review.ts 审核员接口共用）：参数校验 + 事务 + 审计 ----------

const idList = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : []);

/**
 * 审核通过（可批量）。方言文本正确率低于 95% 的包（审核改字太多）默认拦下，返回 409 code=accuracy 和明细；确认后带 force 放行。
 * 每个包在同一个事务里推成标注平台的待标注任务（labelBridge）；
 * filesDir 是录音文件所在目录（平台任务的 media_path 写绝对路径），见 batches.ts 的 labelFilesDir。
 */
export async function reviewApprove(db: Db, reviewer: number, rawIds: unknown, filesDir: string, force = false): Promise<{ approved: number; labelTasks: number }> {
  const ids = idList(rawIds);
  if (!ids.length) throw new LifeError(400, '请选择任务包');
  if (!force) {
    const stats = await packageTextStats(db, ids);
    const low = [...stats].filter(([, s]) => s.textAccuracy !== null && s.textAccuracy < MIN_TEXT_ACCURACY)
      .map(([id, s]) => ({ id, ...s }));
    if (low.length) {
      throw new LifeError(409, `有 ${low.length} 个任务包方言文本正确率低于 ${MIN_TEXT_ACCURACY * 100}%`, { code: 'accuracy', low, min: MIN_TEXT_ACCURACY });
    }
  }
  let n = 0;
  let labelTasks = 0;
  for (const id of ids) {
    const ok = await db.tx(async (q) => {
      if (!(await approvePackage(q, id, reviewer))) return false;
      labelTasks += (await syncPackageToLabel(q, id, reviewer, filesDir))?.created ?? 0;
      return true;
    });
    if (ok) n++;
  }
  if (!n) throw new LifeError(409, '只能审核“待审核”的任务包');
  await audit(db, reviewer, 'package_approve', ids.join(','), { approved: n, labelTasks, force: force || undefined });
  return { approved: n, labelTasks };
}

/** 打回：body = { sentenceIds, note, tags, force } */
export async function reviewReturn(db: Db, reviewer: number, hours: number, pid: number, body: Record<string, unknown> | undefined): Promise<ReturnResult> {
  const note = String(body?.note ?? '').trim().slice(0, 500);
  const sentenceIds = idList(body?.sentenceIds);
  if (!note && !sentenceIds.length) throw new LifeError(400, '请勾选要重录的句子，或写明退回原因');
  const tags: Record<string, string[]> = {};
  const rawTags = body?.tags;
  if (rawTags && typeof rawTags === 'object' && !Array.isArray(rawTags)) {
    for (const [k, v] of Object.entries(rawTags as Record<string, unknown>)) {
      if (Array.isArray(v)) tags[k] = [...new Set(v.filter((t): t is string => typeof t === 'string' && (REVIEW_TAGS as readonly string[]).includes(t)))];
    }
  }
  const force = body?.force === true;
  const out = await db.tx((q) => returnPackage(q, pid, reviewer, hours, { sentenceIds, note, tags, force }));
  await audit(db, reviewer, 'package_return', String(pid), {
    from: out.from, sentences: sentenceIds.length, rejected: out.rejected, note,
    tags: Object.keys(tags).length ? tags : undefined, exported: out.exported || undefined, force: force || undefined,
  });
  return out;
}

/** 作废重发：整包录音作废（不计时长），任务包重新开放给别人领 */
export async function reviewVoid(db: Db, reviewer: number, pid: number): Promise<{ ok: true }> {
  if (!(await db.tx((q) => reopenPackage(q, pid, 'voided', ['submitted'])))) throw new LifeError(409, '只能作废“待审核”的任务包');
  await audit(db, reviewer, 'package_void', String(pid));
  return { ok: true };
}
