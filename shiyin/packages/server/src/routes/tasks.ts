/**
 * 派句子：一句同一时间只租给一个发音人，2 小时内没交回就自动收回。
 * 发音人在本区县有效时长达到上限后不再派。
 */
import { Router } from 'express';
import { SPEAKER_QUOTA_SEC } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { regionOf, withRegion } from '../access';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import type { Queryable } from '../db';

/** 租约：一批 10 句、可能断网录，给 2 小时 */
const LEASE_MINUTES = 120;
const MAX_BATCH = 10;

export interface Task {
  sentenceId: number;
  seq: number;
  textDialect: string;
  textMandarin: string;
  category: string;
  leaseUntil: string;
}

async function speakerVoiceSec(q: Queryable, speakerId: number) {
  return (await q.query<{ s: number }>(
    `select coalesce(sum(voice_sec), 0) as s from sy_recordings where speaker_id = $1 and status in ('pending_review', 'approved')`, [speakerId],
  )).rows[0].s;
}

const toTask = (r: { id: number; seq: number; text_dialect: string; text_mandarin: string; category: string; lease_until: Date }): Task => ({
  sentenceId: r.id, seq: r.seq, textDialect: r.text_dialect, textMandarin: r.text_mandarin, category: r.category,
  leaseUntil: new Date(r.lease_until).toISOString(),
});

export function tasksRouter(ctx: AppCtx) {
  const r = Router({ mergeParams: true });
  r.use(requireUser('admin', 'recorder'), withRegion(ctx.db));

  /**
   * 给某个发音人取一批句子（默认 1 句，最多 ${MAX_BATCH}），手机端先存着，断网也能继续录。
   * exclude：手机端已经拿在手里、或已录完还在上传队列里的句子，不要再返回（但租约保留）。
   * 先返回这个发音人名下已租、未完成的句子（续租），不够再从池子里取。
   */
  r.post('/next', async (req, res) => {
    const g = regionOf(req);
    const speakerId = Number(req.body?.speakerId);
    const count = Math.min(MAX_BATCH, Math.max(1, Number(req.body?.count) || 1));
    const exclude = Array.isArray(req.body?.exclude) ? req.body.exclude.map(Number).filter(Number.isInteger).slice(0, 500) : [];
    const sp = (await ctx.db.query<{ id: number }>('select id from sy_speakers where id = $1 and region_id = $2', [speakerId, g.id])).rows[0];
    if (!sp) return res.status(404).json({ error: '发音人不存在' });
    const used = await speakerVoiceSec(ctx.db, speakerId);
    if (used >= SPEAKER_QUOTA_SEC) return res.status(409).json({ error: '该发音人在本区县的有效时长已满 2 小时，请换一位发音人', code: 'quota_full' });

    type Row = Parameters<typeof toTask>[0];
    const rows = await ctx.db.tx(async (q) => {
      // 过期租约收回
      await q.query(`update sy_sentences set status = 'available', assigned_speaker_id = null, assigned_user_id = null, lease_until = null
                      where region_id = $1 and status = 'assigned' and lease_until < now()`, [g.id]);
      const mine = (await q.query<Row>(
        `update sy_sentences set lease_until = ts_add(now(), ${LEASE_MINUTES * 60}), assigned_user_id = $3
          where id in (select id from sy_sentences
                        where region_id = $1 and status = 'assigned' and assigned_speaker_id = $2 and not (id in (select value from json_each($4)))
                        order by seq limit $5)
          returning id, seq, text_dialect, text_mandarin, category, lease_until`,
        [g.id, speakerId, req.user!.id, exclude, count],
      )).rows;
      const need = count - mine.length;
      if (need <= 0) return mine;
      // 只派旧句子池里的句子：任务包 / 需求批次里的句子（包括移出到未分包的）走兼职抢单，不能被这里领走
      const fresh = (await q.query<Row>(
        `update sy_sentences set status = 'assigned', assigned_speaker_id = $2, assigned_user_id = $3, lease_until = ts_add(now(), ${LEASE_MINUTES * 60})
          where id in (select id from sy_sentences where region_id = $1 and status = 'available'
                         and package_id is null and batch_id is null
                         and last_skip_speaker_id is not $2
                       order by skips, seq limit $4)
          returning id, seq, text_dialect, text_mandarin, category, lease_until`,
        [g.id, speakerId, req.user!.id, need],
      )).rows;
      return [...mine, ...fresh];
    });
    if (!rows.length) return res.status(409).json({ error: '本区县的语料已经全部派完', code: 'pool_empty' });
    const tasks = rows.sort((a, b) => a.seq - b.seq).map(toTask);
    res.json({ tasks, task: tasks[0], speakerVoiceSec: used, quotaLeftSec: SPEAKER_QUOTA_SEC - used });
  });

  /** 跳过这句（读不了、文本有误等），放回句子池 */
  r.post('/skip', async (req, res) => {
    const g = regionOf(req);
    const sentenceId = Number(req.body?.sentenceId);
    const speakerId = Number(req.body?.speakerId);
    const u = await ctx.db.query(
      `update sy_sentences set status = 'available', assigned_speaker_id = null, assigned_user_id = null, lease_until = null,
              skips = skips + 1, last_skip_speaker_id = $3
        where id = $1 and region_id = $2 and status = 'assigned' and assigned_speaker_id = $3`,
      [sentenceId, g.id, speakerId],
    );
    if (u.rowCount) await audit(ctx.db, req.user!.id, 'sentence_skip', String(sentenceId), { speakerId, reason: String(req.body?.reason ?? '').slice(0, 200) });
    res.json({ released: u.rowCount > 0 });
  });

  return r;
}
