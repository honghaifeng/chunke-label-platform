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
  /** 打回前的提交、审核时间和审核人（记进审计，撤销打回时恢复） */
  prev?: { submittedAt: unknown; reviewedAt: unknown; reviewedBy: number | null };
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
  const pkg = (await q.query<{ status: string; claimed_by: number | null; active: number | null; submitted_at: unknown; reviewed_at: unknown; reviewed_by: number | null }>(
    `select p.status, p.claimed_by, (u.active and u.platform_status in ('active', 'shiyin')) as active, p.submitted_at, p.reviewed_at, p.reviewed_by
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
  return { rejected, from, exported, prev: { submittedAt: pkg.submitted_at, reviewedAt: pkg.reviewed_at, reviewedBy: pkg.reviewed_by } };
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
    submittedAt: out.prev?.submittedAt ?? null, reviewedAt: out.prev?.reviewedAt ?? null, reviewedBy: out.prev?.reviewedBy ?? null,
  });
  return out;
}

/** 作废重发：整包录音作废（不计时长），任务包重新开放给别人领 */
export async function reviewVoid(db: Db, reviewer: number, pid: number): Promise<{ ok: true }> {
  if (!(await db.tx((q) => reopenPackage(q, pid, 'voided', ['submitted'])))) throw new LifeError(409, '只能作废“待审核”的任务包');
  await audit(db, reviewer, 'package_void', String(pid));
  return { ok: true };
}

// ---------- 撤销打回（审核误触）----------

export interface UndoReturnInfo {
  ok: boolean;
  /** 不能撤销的原因 */
  reason?: string;
  /** 撤销后回到的状态：submitted / approved */
  from: string | null;
  /** 要恢复的录音句数（打回时勾选重录的句子） */
  restore: number;
  /** 打回之后兼职新录的条数（> 0 不能撤销） */
  newRecordings: number;
}

interface ReturnAudit { from?: string; submittedAt?: string | null; reviewedAt?: string | null; reviewedBy?: number | null }

async function lastReturnAudit(q: Queryable, pid: number): Promise<ReturnAudit | null> {
  const r = (await q.query<{ detail: ReturnAudit | string | null }>(
    `select detail from audit_log where action = $2 and target = $1 order by id desc limit 1`, [String(pid), 'shiyin.package_return'],
  )).rows[0];
  if (!r?.detail) return null;
  return typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail;
}

/** 打回中的句子可恢复的录音：每句取它在这个包里最近的一条录音，必须是打回时作废的（rejected，且早于打回时间） */
async function restorable(q: Queryable, pid: number, returnedAt: unknown) {
  return (await q.query<{ sentence_id: number; recording_id: string | null; rec_status: string | null; rec_at: unknown }>(
    `select s.id as sentence_id, c.id as recording_id, c.status as rec_status, c.created_at as rec_at
       from sy_sentences s
       left join sy_recordings c on c.id = (select x.id from sy_recordings x where x.sentence_id = s.id and x.package_id = $1 and x.status <> 'machine_failed'
                                       order by x.created_at desc limit 1)
      where s.package_id = $1 and s.status = 'available'`, [pid],
  )).rows.map((r) => ({ ...r, ok: r.rec_status === 'rejected' && !!r.rec_at && new Date(r.rec_at as string).getTime() <= new Date(returnedAt as string).getTime() }));
}

/** 能不能撤销打回：包在“打回重录中”、兼职打回后还没录过、打回作废的句子都能找回原录音 */
export async function returnUndoInfo(q: Queryable, pid: number): Promise<UndoReturnInfo> {
  const pkg = (await q.query<{ status: string; returned_count: number; deadline_at: unknown; reviewed_at: unknown }>(
    `select status, returned_count, deadline_at, reviewed_at from sy_packages where id = $1`, [pid],
  )).rows[0];
  const no = (reason: string, extra: Partial<UndoReturnInfo> = {}): UndoReturnInfo => ({ ok: false, reason, from: null, restore: 0, newRecordings: 0, ...extra });
  if (!pkg) return no('任务包不存在');
  if (pkg.status !== 'claimed' || !pkg.returned_count || pkg.deadline_at || !pkg.reviewed_at) return no('这个任务包不在“打回重录中”');
  const a = await lastReturnAudit(q, pid);
  // 很早的版本只能打回待审核的包，审计里没记 from：按待审核算
  const from = a?.from === 'approved' || a?.from === 'submitted' ? a.from : a ? 'submitted' : null;
  if (!from) return no('找不到这次打回的记录，不能撤销');
  const newRecordings = Number((await q.query<{ n: number }>(
    `select count(*) as n from sy_recordings where package_id = $1 and created_at > $2 and status <> 'machine_failed'`, [pid, pkg.reviewed_at],
  )).rows[0].n);
  if (newRecordings) return no(`兼职打回后已经重录了 ${newRecordings} 条，不能撤销；等他提交后正常审核`, { from, newRecordings });
  const list = await restorable(q, pid, pkg.reviewed_at);
  const bad = list.filter((x) => !x.ok).length;
  if (bad) return no(`有 ${bad} 句找不到打回前的录音，不能撤销`, { from });
  return { ok: true, from, restore: list.length, newRecordings: 0 };
}

/** 撤销打回：恢复打回前的状态（待审核 / 已通过），打回时作废的录音恢复，打回次数减 1，退回原因清掉 */
export async function undoReturn(q: Queryable, pid: number): Promise<UndoReturnInfo> {
  const pkg = (await q.query<{ reviewed_at: unknown }>(`select reviewed_at from sy_packages where id = $1`, [pid])).rows[0];
  const info = await returnUndoInfo(q, pid);
  if (!pkg || !info.ok) throw new LifeError(409, info.reason ?? '不能撤销');
  const from = info.from!;
  const a = (await lastReturnAudit(q, pid)) ?? {};
  const target = from === 'approved' ? 'approved' : 'pending_review';
  for (const x of await restorable(q, pid, pkg.reviewed_at)) {
    await q.query(`update sy_recordings set status = $2, review_tags = null where id = $1`, [x.recording_id, target]);
    await q.query(`update sy_sentences set status = 'done', recording_id = $2, lease_until = null where id = $1 and status = 'available'`, [x.sentence_id, x.recording_id]);
  }
  if (from === 'approved') {
    await q.query(`update sy_recordings set status = 'approved' where package_id = $1 and status = 'pending_review'`, [pid]);
    await q.query(`update sy_package_claims set ended_at = now(), outcome = 'approved' where package_id = $1 and ended_at is null`, [pid]);
  }
  // 老的打回记录没有原提交 / 审核时间：提交时间用打回时间代替；已通过的审核时间用打回时间代替、审核人不变
  const submittedAt = a.submittedAt ?? pkg.reviewed_at;
  const reviewedAt = a.reviewedAt !== undefined ? a.reviewedAt : from === 'approved' ? pkg.reviewed_at : null;
  const reviewedBy = a.reviewedBy !== undefined ? a.reviewedBy : null;
  const u = await q.query(
    `update sy_packages set status = $2, submitted_at = $3, reviewed_at = $4, reviewed_by = coalesce($5, case when $2 = 'approved' then reviewed_by end),
            review_note = null, deadline_at = null, returned_count = max(returned_count - 1, 0)
      where id = $1 and status = 'claimed' returning id`,
    [pid, from, submittedAt, reviewedAt, reviewedBy],
  );
  if (!rows(u)) throw new LifeError(409, '任务包状态已变化，请刷新后重试');
  return info;
}

export async function reviewUndoReturn(db: Db, actor: number, pid: number): Promise<UndoReturnInfo> {
  const out = await db.tx((q) => undoReturn(q, pid));
  await audit(db, actor, 'package_return_undo', String(pid), { from: out.from, restored: out.restore });
  return out;
}
