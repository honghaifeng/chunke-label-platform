/**
 * 任务包审核（管理员、审核员 qc、开了审核权限的兼职）：待审/已通过列表、任务包详情（含正字提示）、
 * 通过、打回（含已通过的包）、作废、修改“正确方言文本”。
 */
import { Router, type Request, type Response } from 'express';
import { lintTranscript } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireReviewer } from '../auth/session';
import { intParams } from '../params';
import { entriesForRegion, hintsFor, type OrthoEntry, type OrthoHint } from '../orthography';
import { expireOverdue, LifeError, returnUndoInfo, reviewApprove, reviewReturn, reviewUndoReturn, reviewVoid } from '../packageLife';
import { CURRENT, labelFilesDir } from './batches';
import { withTextStats } from '../textStats';
import { leavePresence, presenceOf, touchPresence } from '../reviewPresence';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUSES = ['submitted', 'approved', 'claimed', 'open', 'all'];

/** 正字条目查不出来（正字表没配、函数出错）不影响审核：返回空 */
async function safeEntries(ctx: AppCtx, regionId: number): Promise<OrthoEntry[]> {
  try {
    return await entriesForRegion(ctx.db, regionId);
  } catch {
    return [];
  }
}

function safeHints(mandarin: string, transcript: string, entries: OrthoEntry[]): OrthoHint[] {
  if (!entries.length) return [];
  try {
    return hintsFor(mandarin, transcript, entries);
  } catch {
    return [];
  }
}

export function reviewRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireReviewer());
  // 录音 id 是 uuid，单独校验；:pid 是整数
  intParams(r, 'pid');

  const life = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      res.json(await fn(req));
    } catch (err) {
      if (err instanceof LifeError) return res.status(err.status).json({ error: err.message, ...err.extra });
      throw err;
    }
  };

  /** 任务包列表：status = submitted（默认）| approved | claimed | open | all */
  r.get('/packages', async (req, res) => {
    await expireOverdue(ctx.db);
    const qs = req.query as Record<string, string | undefined>;
    const status = STATUSES.includes(qs.status ?? '') ? qs.status! : 'submitted';
    const batchId = qs.batchId && /^[0-9]{1,9}$/.test(qs.batchId) ? Number(qs.batchId) : null;
    const page = Math.max(1, Math.min(100000, Number(qs.page) || 1));
    const size = Math.max(1, Math.min(200, Number(qs.size) || 50));
    // 审核员筛选：me = 我审过的（通过的、打回的）；none = 还没人审过；数字 = 某个审核员
    const rv = qs.reviewer === 'me' ? req.user!.id : qs.reviewer && /^[0-9]{1,9}$/.test(qs.reviewer) ? Number(qs.reviewer) : null;
    const noReviewer = qs.reviewer === 'none';
    const regionId = qs.regionId && /^[0-9]{1,9}$/.test(qs.regionId) ? Number(qs.regionId) : null;
    const where = `($1 = 'all' or p.status = $1) and ($2 is null or p.batch_id = $2)
      and ($3 is null or p.reviewed_by = $3) and (not $4 or p.reviewed_by is null) and ($5 is null or p.region_id = $5)`;
    const params = [status, batchId, rv, noReviewer, regionId];
    const order = status === 'approved' ? 'p.reviewed_at desc nulls last, p.id' : status === 'all' ? 'p.id desc' : 'p.submitted_at nulls last, p.id';
    const rows = await ctx.db.query(
      `select p.id, p.seq, p.name, p.size, p.status, p.claimed_at as "claimedAt", p.submitted_at as "submittedAt", p.deadline_at as "deadlineAt",
              p.reviewed_at as "reviewedAt", p.returned_count as "returnedCount", b.id as "batchId", b.name as "batchName",
              p.reviewed_by as "reviewerId", rv.display_name as "reviewerName",
              g.id as "regionId", g.province, g.city, g.county, u.id as "workerId", u.display_name as "workerName", o.name as "orgName",
              (select count(*) from sy_sentences s where s.package_id = p.id and s.status = 'done') as recorded,
              (select count(*) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT} and c.forced) as forced,
              (select coalesce(sum(s.ref_duration_sec), 0) from sy_sentences s where s.package_id = p.id) as "refSec",
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT}) as "durationSec",
              (select count(*) from sy_recordings c where c.package_id = p.id and c.created_at > p.reviewed_at and c.status <> 'machine_failed') as "newSinceReturn"
         from sy_packages p join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id
         left join sy_users u on u.id = p.claimed_by left join sy_organizations o on o.id = u.org_id left join sy_users rv on rv.id = p.reviewed_by
        where ${where} order by ${order} limit ${size} offset ${(page - 1) * size}`,
      params,
    );
    const total = (await ctx.db.query<{ n: number }>(`select count(*) as n from sy_packages p where ${where}`, params)).rows[0].n;
    const items = await withTextStats(ctx.db, rows.rows as Array<{ id: number }>);
    // 谁正在审核（审核页心跳记在内存里）；mine = 当前用户自己
    const pres = presenceOf(items.map((i) => i.id));
    res.json({
      items: items.map((i) => ({ ...i, reviewing: (pres.get(i.id) ?? []).map((v) => ({ name: v.name, since: new Date(v.since).toISOString(), mine: v.userId === req.user!.id })) })),
      total, page, size,
    });
  });

  /** 审核页心跳（打开时和之后每 20 秒）：记下我在审核这个包，返回其他也在审核的人；leave = 离开页面 */
  r.post('/packages/:pid/presence', (req, res) => {
    const pid = Number(req.params.pid);
    if (req.body?.leave) {
      leavePresence(pid, req.user!.id);
      return res.json({ others: [] });
    }
    const others = touchPresence(pid, req.user!.id, req.user!.displayName || req.user!.username);
    res.json({ others: others.map((v) => ({ name: v.name, since: new Date(v.since).toISOString() })) });
  });

/** 审核列表的筛选下拉：能审核的人（管理员、审核员、开了审核权限的兼职，以及审过包的人）、有任务包的区县 */
  r.get('/filters', async (_req, res) => {
    const reviewers = (await ctx.db.query(
      `select u.id, coalesce(u.display_name, u.username) as name, u.role
         from sy_users u
        where (u.active and (u.role <> 'recorder' or u.can_review)) or exists (select 1 from sy_packages p where p.reviewed_by = u.id)
        order by case when u.role = 'recorder' then 1 else 0 end, u.id`,
    )).rows;
    const regions = (await ctx.db.query(
      `select g.id, g.province, g.city, g.county from sy_regions g where exists (select 1 from sy_packages p where p.region_id = g.id and p.size > 0)
        order by g.province_py, g.city_py, g.county_py`,
    )).rows;
    res.json({ reviewers, regions });
  });

  /** 审核列表的批次下拉（审核员调不了 /api/batches） */
  r.get('/batches', async (_req, res) => {
    const rows = await ctx.db.query(`select id, name from sy_batches order by id desc`);
    res.json(rows.rows);
  });

  /** 任务包详情：每句的录音、方言文本、正字提示 */
  r.get('/packages/:pid', async (req, res) => {
    const pid = Number(req.params.pid);
    await expireOverdue(ctx.db);
    const pkg = (await ctx.db.query<{ regionId: number }>(
      `select p.id, p.seq, p.name, p.published, p.size, p.status, p.batch_id as "batchId", b.name as "batchName", b.phase,
              p.region_id as "regionId", g.province, g.city, g.county, g.dialect,
              u.id as "workerId", u.display_name as "workerName", u.active as "workerActive",
              p.claimed_at as "claimedAt", p.deadline_at as "deadlineAt", p.submitted_at as "submittedAt", p.reviewed_at as "reviewedAt",
              p.review_note as "reviewNote", p.returned_count as "returnedCount", p.reviewed_by as "reviewerId", r.display_name as "reviewerName"
         from sy_packages p join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id
         left join sy_users u on u.id = p.claimed_by left join sy_users r on r.id = p.reviewed_by
        where p.id = $1`, [pid],
    )).rows[0];
    if (!pkg) return res.status(404).json({ error: '任务包不存在' });
    const claims = await ctx.db.query(
      `select pc.id, pc.claimed_at as "claimedAt", pc.ended_at as "endedAt", pc.outcome, u.id as "workerId", u.display_name as "workerName",
              (select count(*) from sy_recordings c where c.package_id = pc.package_id and c.recorder_id = pc.user_id
                 and c.created_at >= pc.claimed_at and (pc.ended_at is null or c.created_at <= pc.ended_at)
                 and c.status <> 'machine_failed') as recordings
         from sy_package_claims pc join sy_users u on u.id = pc.user_id where pc.package_id = $1 order by pc.claimed_at`, [pid],
    );
    const items = await ctx.db.query<{ textMandarin: string; rawTranscript: string; transcript: string | null }>(
      `select s.id, s.seq, s.text_dialect as "textDialect", s.text_mandarin as "textMandarin", s.status, s.ref_duration_sec as "refSec",
              s.text_dialect as "rawTranscript",
              c.id as "recordingId", c.status as "recordingStatus", c.transcript, c.duration_sec as "durationSec", c.voice_sec as "voiceSec", c.forced,
              c.noise_scene as "noiseScene", c.created_at as "recordedAt", c.server_analysis -> 'issues' as issues,
              (c.transcript_edited_at is not null) as "transcriptEdited", c.transcript_edited_at as "transcriptEditedAt",
              e.display_name as "transcriptEditorName", c.review_tags as "reviewTags",
              (c.sample_no is not null or c.exported_at is not null) as exported,
              (select count(*) from sy_recordings x where x.sentence_id = s.id) as attempts,
              (select count(*) from sy_recordings x where x.sentence_id = s.id and x.package_id = s.package_id and x.status = 'rejected') as "rejectedTimes",
              (select x.review_tags from sy_recordings x where x.sentence_id = s.id and x.package_id = s.package_id and x.status = 'rejected'
                order by x.created_at desc limit 1) as "lastRejectTags"
         from sy_sentences s left join sy_recordings c on c.id = s.recording_id left join sy_users e on e.id = c.transcript_edited_by
        where s.package_id = $1 order by s.seq`,
      [pid],
    );
    const entries = await safeEntries(ctx, pkg.regionId);
    // 退回过、还没重新审完的包（待审核 / 录制中）：reviewed_at 就是最近一次退回的时间，之后录的就是“退回后重录”
    const p = pkg as unknown as { status: string; returnedCount: number; reviewedAt: string | Date | null };
    const lastReturn = Number(p.returnedCount) > 0 && (p.status === 'submitted' || p.status === 'claimed') && p.reviewedAt ? new Date(p.reviewedAt).getTime() : null;
    const out = items.rows.map((it) => ({
      ...it,
      ...(() => {
        const x = it as unknown as { recordingId: string | null; recordedAt: string | Date | null; rejectedTimes: number; lastRejectTags: unknown };
        const tags = typeof x.lastRejectTags === 'string' ? JSON.parse(x.lastRejectTags) : x.lastRejectTags;
        return {
          rejectedTimes: Number(x.rejectedTimes ?? 0),
          lastRejectTags: Array.isArray(tags) ? tags : [],
          /** 最近一次退回之后重新录的 */
          redone: lastReturn !== null && !!x.recordingId && !!x.recordedAt && new Date(x.recordedAt).getTime() > lastReturn,
        };
      })(),
      transcriptEdited: !!(it as { transcriptEdited?: boolean }).transcriptEdited,
      hints: safeHints(it.textMandarin, it.transcript ?? it.rawTranscript, entries),
    }));
    const exported = out.filter((it) => (it as { exported?: boolean }).exported).length;
    res.json({ package: pkg, items: out, claims: claims.rows, exported });
  });

  /** 右侧栏：本包区县适用的正字条目，q 过滤方言词、普通话、音标 */
  r.get('/packages/:pid/orthography', async (req, res) => {
    const pid = Number(req.params.pid);
    const pkg = (await ctx.db.query<{ region_id: number }>('select region_id from sy_packages where id = $1', [pid])).rows[0];
    if (!pkg) return res.status(404).json({ error: '任务包不存在' });
    const q = String(req.query.q ?? '').trim().toLowerCase();
    let entries = await safeEntries(ctx, pkg.region_id);
    if (q) entries = entries.filter((e) => [e.word, e.mandarin, e.phonetic].some((v) => String(v ?? '').toLowerCase().includes(q)));
    res.json(entries);
  });

  // 审核通过时同一事务里推到标注平台（与管理员审核一致）
  /**
   * 审核进度（需重录标记、问题标签、退回备注、听过的句子、看到哪一句）：页面自动保存，退出再进来接着审。
   * 只在同一次提交、且之后没有审核结论时有效：兼职重新提交、通过、打回之后都不再带出来。
   */
  r.get('/packages/:pid/draft', async (req, res) => {
    const d = (await ctx.db.query<{ data: unknown; byName: string | null; updatedAt: string }>(
      `select d.data, u.display_name as "byName", d.updated_at as "updatedAt"
         from sy_review_drafts d join sy_packages p on p.id = d.package_id left join sy_users u on u.id = d.updated_by
        where d.package_id = $1 and p.status in ('submitted', 'approved')
          and (d.submitted_at = p.submitted_at or (d.submitted_at is null and p.submitted_at is null))
          and (p.reviewed_at is null or p.reviewed_at < d.updated_at)`, [Number(req.params.pid)],
    )).rows[0];
    if (!d) return res.json(null);
    res.json({ ...d, data: typeof d.data === 'string' ? JSON.parse(d.data) : d.data });
  });
  r.post('/packages/:pid/draft', async (req, res) => {
    const b = req.body ?? {};
    const ints = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 2000) : []);
    const marked = ints(b.marked);
    const tagsIn = (b.tags && typeof b.tags === 'object' ? b.tags : {}) as Record<string, unknown>;
    const tags = Object.fromEntries(marked.map((id) => {
      const t = tagsIn[id];
      return [id, (Array.isArray(t) ? t : []).filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 30)).slice(0, 20)];
    }));
    const data = {
      marked, tags, note: typeof b.note === 'string' ? b.note.slice(0, 1000) : '', listened: ints(b.listened),
      curId: Number.isInteger(b.curId) ? b.curId : null,
    };
    const r2 = await ctx.db.query(
      `insert into sy_review_drafts(package_id, submitted_at, data, updated_by, updated_at)
       select id, submitted_at, $2, $3, now() from sy_packages where id = $1
       on conflict (package_id) do update set submitted_at = excluded.submitted_at, data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      [Number(req.params.pid), JSON.stringify(data), req.user!.id],
    );
    if (!r2.rowCount) return res.status(404).json({ error: '任务包不存在' });
    res.json({ ok: true });
  });

  r.post('/packages/approve', life((req) => reviewApprove(ctx.db, req.user!.id, req.body?.ids, labelFilesDir(ctx), req.body?.force === true)));
  r.post('/packages/:pid/return', life((req) => reviewReturn(ctx.db, req.user!.id, ctx.config.packageHours, Number(req.params.pid), req.body)));
  r.post('/packages/:pid/void', life((req) => reviewVoid(ctx.db, req.user!.id, Number(req.params.pid))));

  /** 撤销打回（误触）：能不能撤、撤销后回到什么状态、恢复几句 */
  r.get('/packages/:pid/undo-return', async (req, res) => {
    res.json(await returnUndoInfo(ctx.db, Number(req.params.pid)));
  });
  /** 撤销打回：兼职打回后还没重录时，恢复到打回前（待审核 / 已通过） */
  r.post('/packages/:pid/undo-return', life((req) => reviewUndoReturn(ctx.db, req.user!.id, Number(req.params.pid))));

  /**
   * 修改“正确方言文本”：{ transcript } 改成新文本；{ revert: true } 还原成甲方方言原文（sentences.text_dialect）。
   * 只能改当前有效的录音（待审核、已通过）。返回文本规范检查结果，有问题也照样保存（审核员可以继续改）。
   */
  r.patch('/recordings/:rid', async (req, res) => {
    const id = String(req.params.rid);
    if (!UUID_RE.test(id)) return res.status(400).json({ error: '参数 id 不正确' });
    const revert = req.body?.revert === true;
    const text = revert ? '' : String(req.body?.transcript ?? '').trim();
    if (!revert && !text) return res.status(400).json({ error: '方言文本不能为空' });
    if (text.length > 1000) return res.status(400).json({ error: '方言文本太长' });
    const cur = (await ctx.db.query<{ status: string; transcript: string; raw: string; package_id: number | null }>(
      `select c.status, c.transcript, s.text_dialect as raw, c.package_id from sy_recordings c join sy_sentences s on s.id = c.sentence_id where c.id = $1`, [id],
    )).rows[0];
    if (!cur) return res.status(404).json({ error: '录音不存在' });
    if (!['pending_review', 'approved'].includes(cur.status)) return res.status(409).json({ error: '这条录音已作废或被替换，不能再改文本' });
    const row = (await ctx.db.query<{ transcript: string; edited_at: Date | null }>(
      revert
        ? `update sy_recordings set transcript = (select s.text_dialect from sy_sentences s where s.id = sy_recordings.sentence_id),
                    transcript_edited_by = null, transcript_edited_at = null
             where id = $1 returning transcript, transcript_edited_at as edited_at`
        : `update sy_recordings set transcript = $2, transcript_edited_by = $3, transcript_edited_at = now() where id = $1
             returning transcript, transcript_edited_at as edited_at`,
      revert ? [id] : [id, text, req.user!.id],
    )).rows[0];
    await audit(ctx.db, req.user!.id, revert ? 'transcript_revert' : 'transcript_edit', id, {
      packageId: cur.package_id, from: cur.transcript, to: row.transcript,
    });
    res.json({
      transcript: row.transcript,
      edited: !!row.edited_at,
      editedAt: row.edited_at,
      editorName: row.edited_at ? req.user!.displayName : null,
      issues: lintTranscript(row.transcript),
    });
  });

  return r;
}
