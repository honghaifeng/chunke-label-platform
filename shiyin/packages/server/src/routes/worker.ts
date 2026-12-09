/**
 * 兼职端：看本区县可领的任务包 → 抢单 → 逐句录音（上传走 /api/recordings）→ 提交任务包。
 * 能领哪些包：家乡区县与任务包区县一致（省、区县名称宽松匹配：“竹溪”=“竹溪县”）。
 * 领取后须在 PACKAGE_HOURS（默认 12）小时内提交，否则自动释放；提交后管理员审核通过才计入实际时长。
 */
import { Router } from 'express';
import { sameName } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import type { Queryable } from '../db';
import { CURRENT } from './batches';
import { expireOverdue, reopenPackage } from '../packageLife';
import { logLine, logWho, uaTag } from '../log';
import { intParams } from '../params';
import { nextSpeakerCode } from '../speakerCode';
import { fmtDuration, formalQuota } from '../workerQuota';

interface Home {
  home_province: string | null;
  home_city: string | null;
  home_county: string | null;
}

async function homeOf(db: Queryable, userId: number): Promise<Home> {
  return (await db.query<Home>('select home_province, home_city, home_county from sy_users where id = $1', [userId])).rows[0];
}

/** 家乡对应的区县 id 列表（同名区县可能不止一个，所以按省 + 区县一起比） */
async function homeRegionIds(db: Queryable, h: Home): Promise<number[]> {
  if (!h.home_province || !h.home_county) return [];
  const regions = (await db.query<{ id: number; province: string; county: string }>('select id, province, county from sy_regions where active')).rows;
  return regions.filter((g) => sameName(g.province, h.home_province!) && sameName(g.county, h.home_county!)).map((g) => g.id);
}

/** 兼职在某区县的发音人编号：第一次领这个区县的包时建，资料取自账号档案 */
async function ensureSpeaker(q: Queryable, userId: number, regionId: number): Promise<number> {
  const got = (await q.query<{ id: number }>('select id from sy_speakers where user_id = $1 and region_id = $2', [userId, regionId])).rows[0];
  if (got) return got.id;
  const u = (await q.query<Record<string, never>>(
    `select display_name, gender, age, occupation, home_province, home_city, home_county, long_term_local, parents_local,
            preschool_dialect, other_dialects, literate, consent_version, consent_at from sy_users where id = $1`, [userId],
  )).rows[0] as unknown as Record<string, string | number | boolean | Date>;
  // 发音人编号全局唯一、一人一号：这个兼职在别的区县已有编号就沿用
  const code = await nextSpeakerCode(q, userId);
  return (await q.query<{ id: number }>(
    `insert into sy_speakers(region_id, code, name_abbr, gender, age, native_province, native_city, native_county, residence, long_term_local,
                          occupation, parents_local, preschool_dialect, other_dialects, literate, consent_version, consent_at, created_by, user_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18) returning id`,
    [regionId, code, u.display_name, u.gender, u.age, u.home_province, u.home_city ?? '', u.home_county,
      u.home_county, u.long_term_local, u.occupation, u.parents_local, u.preschool_dialect, u.other_dialects, u.literate,
      u.consent_version, u.consent_at, userId],
  )).rows[0].id;
}

const PKG_COLS = `p.id, p.seq, p.name, p.size, p.status, p.claimed_at as "claimedAt", p.submitted_at as "submittedAt",
  p.deadline_at as "deadlineAt", p.reviewed_at as "reviewedAt", p.review_note as "reviewNote", p.returned_count as "returnedCount",
  b.id as "batchId", b.name as "batchName", b.phase, g.id as "regionId", g.province, g.city, g.county, g.dialect,
  (select count(*) from sy_sentences s where s.package_id = p.id and s.status = 'done') as recorded,
  (select coalesce(sum(s.ref_duration_sec), 0) from sy_sentences s where s.package_id = p.id) as "refSec",
  (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT}) as "durationSec"`;

export function workerRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('recorder'));
  intParams(r, 'id');

  /**
   * 手机端存储错误上报（华为浏览器、微信内置浏览器存不进录音等），记进审计 client_error，用于统计机型 / 浏览器。
   * 每个账号每小时最多记 30 条，字段截断，防止刷屏。
   */
  const errCount = new Map<number, { n: number; reset: number }>();
  r.post('/client-error', async (req, res) => {
    const uid = req.user!.id;
    const now = Date.now();
    const c = errCount.get(uid);
    const cur = c && c.reset > now ? c : { n: 0, reset: now + 3_600_000 };
    cur.n++;
    errCount.set(uid, cur);
    if (cur.n > 30) return res.json({ ok: true, skipped: true });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const str = (v: unknown, n: number) => String(v ?? '').slice(0, n);
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    // 环境参数（屏幕、内存、网络、存储、页面状态等）：只收一层的简单值，最多 40 项
    const env: Record<string, string | number | boolean | null> = {};
    if (b.env && typeof b.env === 'object') {
      for (const [k, v] of Object.entries(b.env as Record<string, unknown>).slice(0, 40)) {
        env[k.slice(0, 40)] = typeof v === 'number' || typeof v === 'boolean' || v === null ? v : str(v, 120);
      }
    }
    const detail = {
      name: str(b.name, 80), message: str(b.message, 300), ua: str(b.ua, 300), path: str(b.path, 100),
      usage: num(b.usage), quota: num(b.quota), online: b.online === true, env,
    };
    await audit(ctx.db, uid, 'client_error', str(b.kind, 40), detail);
    logLine('warn', 'client-error', {
      kind: str(b.kind, 40), user: logWho(req), err: JSON.stringify(`${detail.name} ${detail.message}`.trim()),
      browser: JSON.stringify(uaTag(detail.ua)), page: detail.path, online: detail.online,
      storage: detail.quota ? `${Math.round((detail.usage ?? 0) / 1048576)}MB/${Math.round(detail.quota / 1048576)}MB` : null,
      env, ua: JSON.stringify(detail.ua),
    });
    res.json({ ok: true });
  });

  r.get('/me', async (req, res) => {
    const u = (await ctx.db.query(
      `select u.id, u.display_name as "displayName", u.phone, u.gender, u.age, u.occupation, u.home_province as "homeProvince",
              u.home_city as "homeCity", u.home_county as "homeCounty", u.loc_source as "locSource", o.name as "orgName"
         from sy_users u left join sy_organizations o on o.id = u.org_id where u.id = $1`, [req.user!.id],
    )).rows[0];
    // 实际时长 = 审核通过的；待审核 = 已提交没审的；录制中 = 还没提交的包里已录的
    const stats = (await ctx.db.query(
      `select count(*) as recordings,
              coalesce(sum(c.duration_sec) filter (where c.status = 'approved'), 0) as "settledSec",
              coalesce(sum(c.duration_sec) filter (where c.status = 'pending_review' and p.status = 'submitted'), 0) as "reviewSec",
              coalesce(sum(c.duration_sec) filter (where c.status = 'pending_review' and p.status = 'claimed'), 0) as "activeSec",
              count(*) filter (where c.forced) as forced,
              (select count(*) from sy_packages where claimed_by = $1 and status = 'approved') as "approvedPackages"
         from sy_recordings c left join sy_packages p on p.id = c.package_id
        where c.recorder_id = $1 and c.status in ${CURRENT}`, [req.user!.id],
    )).rows[0];
    const quota = await formalQuota(ctx.db, req.user!.id, ctx.config.maxWorkerFormalSec);
    // 甲方退回的句子：录音作废，时长已从实际时长里扣除
    const clientRejected = (await ctx.db.query(
      `select r.audio_id as "audioId", r.text_dialect as text, r.duration_sec as "durationSec", r.reason, r.created_at as "createdAt",
              b.name as "batchName", g.county
         from sy_client_rejections r join sy_batches b on b.id = r.batch_id left join sy_regions g on g.id = r.region_id
        where r.recorder_id = $1 order by r.created_at desc, r.id desc limit 500`, [req.user!.id],
    )).rows;
    res.json({ ...u, stats, quota, clientRejected, geoEnabled: !!ctx.config.amapKey });
  });

  /** 修改家乡（会改变能领的任务包）。已有进行中的任务包时不能改 */
  r.patch('/me/home', async (req, res) => {
    const p = String(req.body?.homeProvince ?? '').trim();
    const c = String(req.body?.homeCity ?? '').trim();
    const k = String(req.body?.homeCounty ?? '').trim();
    if (!p || !k) return res.status(400).json({ error: '请选择省、市、区县' });
    const active = (await ctx.db.query(`select 1 from sy_packages where claimed_by = $1 and status = 'claimed'`, [req.user!.id])).rowCount;
    if (active) return res.status(409).json({ error: '你还有没提交的任务包，提交后才能修改家乡' });
    const src = req.body?.locSource === 'gps' ? 'gps' : 'manual';
    await ctx.db.query('update sy_user_profiles set home_province = $2, home_city = $3, home_county = $4, loc_source = $5 where id = $1', [req.user!.id, p, c, k, src]);
    await audit(ctx.db, req.user!.id, 'home_update', `${p}${c}${k}`);
    res.json({ ok: true });
  });

  /** 我的任务包 + 本区县可领的任务包 */
  r.get('/packages', async (req, res) => {
    await expireOverdue(ctx.db);
    const home = await homeOf(ctx.db, req.user!.id);
    const regionIds = await homeRegionIds(ctx.db, home);
    const mine = await ctx.db.query(
      `select ${PKG_COLS} from sy_packages p join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id
        where p.claimed_by = $1 order by (p.status = 'claimed') desc, p.claimed_at desc limit 50`, [req.user!.id],
    );
    // 最近 7 天超时释放、被收回、被作废的（提醒兼职）
    const lost = await ctx.db.query(
      `select pc.package_id as id, pc.outcome, pc.ended_at as "endedAt", k.seq, b.name as "batchName", g.county
         from sy_package_claims pc join sy_packages k on k.id = pc.package_id join sy_batches b on b.id = k.batch_id join sy_regions g on g.id = k.region_id
        where pc.user_id = $1 and pc.outcome in ('expired', 'reclaimed', 'voided') and pc.ended_at > ts_add(now(), -604800)
        order by pc.ended_at desc limit 10`, [req.user!.id],
    );
    const available = regionIds.length
      ? await ctx.db.query(
        `select ${PKG_COLS} from sy_packages p join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id
          where p.status = 'open' and p.size > 0 and p.published and b.status = 'published' and p.region_id in (select value from json_each($1))
          order by b.id, p.seq limit 50`, [regionIds],
      )
      : { rows: [] };
    res.json({
      home: { province: home.home_province, city: home.home_city, county: home.home_county },
      matched: regionIds.length > 0,
      maxActive: ctx.config.maxActivePackages,
      packageHours: ctx.config.packageHours,
      quota: await formalQuota(ctx.db, req.user!.id, ctx.config.maxWorkerFormalSec),
      mine: mine.rows,
      lost: lost.rows,
      available: available.rows,
    });
  });

  /** 抢单：同一个包只有一个人能抢到 */
  r.post('/packages/:id/claim', async (req, res) => {
    const id = Number(req.params.id);
    await expireOverdue(ctx.db);
    const home = await homeOf(ctx.db, req.user!.id);
    const regionIds = await homeRegionIds(ctx.db, home);
    const result = await ctx.db.tx(async (q) => {
      const active = (await q.query<{ n: number }>(`select count(*) as n from sy_packages where claimed_by = $1 and status = 'claimed'`, [req.user!.id])).rows[0].n;
      if (active >= ctx.config.maxActivePackages) return { error: `你还有 ${active} 个任务包没提交，先录完提交再领新的`, status: 409 as const };
      // 正式时长上限：这个包的参考时长加上已用、在录的会超过上限就不让领
      const target = (await q.query<{ phase: string; ref: number }>(
        `select b.phase, (select coalesce(sum(s.ref_duration_sec), 0) from sy_sentences s where s.package_id = p.id) as ref
           from sy_packages p join sy_batches b on b.id = p.batch_id where p.id = $1`, [id],
      )).rows[0];
      if (target?.phase === '正式') {
        const qt = await formalQuota(q, req.user!.id, ctx.config.maxWorkerFormalSec);
        if (qt.usedSec + qt.reservedSec + Number(target.ref) > qt.capSec) {
          return {
            error: `每个账号正式录音最多 ${fmtDuration(qt.capSec)}，你还剩 ${fmtDuration(qt.remainingSec)}，这个包参考时长约 ${fmtDuration(Number(target.ref))}，超出了，不能领`,
            status: 409 as const,
          };
        }
      }
      const pkg = (await q.query<{ region_id: number }>(
        `update sy_packages as p set status = 'claimed', claimed_by = $2, claimed_at = now(), deadline_at = ts_add(now(), $4 * 3600),
                review_note = null, returned_count = 0
          where p.id = $1 and p.status = 'open' and p.size > 0 and p.published and p.region_id in (select value from json_each($3))
            and exists (select 1 from sy_batches b where b.id = p.batch_id and b.status = 'published')
          returning region_id`,
        [id, req.user!.id, regionIds, ctx.config.packageHours],
      )).rows[0];
      if (!pkg) return { error: '手慢了，这个任务包已被别人领走（或不属于你的区县）', status: 409 as const };
      await q.query('insert into sy_package_claims(package_id, user_id) values ($1, $2)', [id, req.user!.id]);
      await ensureSpeaker(q, req.user!.id, pkg.region_id);
      return { ok: true };
    });
    if ('error' in result && result.error) return res.status(409).json({ error: result.error });
    await audit(ctx.db, req.user!.id, 'package_claim', String(id));
    res.json({ ok: true });
  });

  /** 任务包里的句子（只有领取人能看） */
  r.get('/packages/:id', async (req, res) => {
    const id = Number(req.params.id);
    await expireOverdue(ctx.db);
    const pkg = (await ctx.db.query<{ region_id: number; claimed_by: number; claimedAt: string | null }>(
      `select ${PKG_COLS}, p.region_id, p.claimed_by from sy_packages p join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id where p.id = $1`, [id],
    )).rows[0];
    if (!pkg || pkg.claimed_by !== req.user!.id) return res.status(404).json({ error: '任务包不存在或已不在你名下（可能超时被释放）' });
    const speaker = (await ctx.db.query<{ id: number; code: string }>('select id, code from sy_speakers where user_id = $1 and region_id = $2', [req.user!.id, pkg.region_id])).rows[0];
    const items = await ctx.db.query(
      `select s.id as "sentenceId", s.seq, s.text_dialect as "textDialect", s.text_mandarin as "textMandarin", s.category, s.status, s.ref_duration_sec as "refSec",
              c.id as "recordingId", c.duration_sec as "durationSec", c.forced, c.transcript,
              -- 退回原因：这句等着重录时，取本次领取以来自己被打回的最后一条录音上的问题标签（数组；没勾标签为 []，未被打回为 null）
              -- review_tags 存 JSON 文本，按别名 reviewTags 在查询层解析；时间是 ISO 文本，直接比较
              case when s.recording_id is null then (
                select x.review_tags from sy_recordings x
                 where x.sentence_id = s.id and x.package_id = s.package_id and x.recorder_id = $2 and x.status = 'rejected'
                   and x.review_tags is not null and x.created_at >= $3
                 order by x.created_at desc limit 1) end as "reviewTags"
         from sy_sentences s left join sy_recordings c on c.id = s.recording_id where s.package_id = $1 order by s.seq`, [id, req.user!.id, pkg.claimedAt],
    );
    const { region_id: _r, claimed_by: _c, ...rest } = pkg as unknown as Record<string, unknown>;
    res.json({ package: rest, speaker, items: items.rows });
  });

  /** 提交任务包：所有句子都录完才能提交；提交后等管理员审核 */
  r.post('/packages/:id/submit', async (req, res) => {
    const id = Number(req.params.id);
    await expireOverdue(ctx.db);
    const left = (await ctx.db.query<{ n: number }>(`select count(*) as n from sy_sentences where package_id = $1 and status <> 'done'`, [id])).rows[0].n;
    if (left) return res.status(409).json({ error: `还有 ${left} 句没录完` });
    const u = await ctx.db.query(`update sy_packages set status = 'submitted', submitted_at = now() where id = $1 and claimed_by = $2 and status = 'claimed'`, [id, req.user!.id]);
    if (!u.rowCount) return res.status(404).json({ error: '任务包不存在、已提交，或已超时被释放' });
    await audit(ctx.db, req.user!.id, 'package_submit', String(id));
    res.json({ ok: true });
  });

  /** 放弃任务包：退回池子别人可以再领；已录的作废（不计时长，后台仍可查看） */
  r.post('/packages/:id/release', async (req, res) => {
    const id = Number(req.params.id);
    // 归属检查放在事务里、写进 update 条件：只放弃仍在自己名下、录制中的包
    if (!(await ctx.db.tx((q) => reopenPackage(q, id, 'released', ['claimed'], false, req.user!.id)))) {
      return res.status(409).json({ error: '任务包不存在、已不在你名下，或不能放弃' });
    }
    await audit(ctx.db, req.user!.id, 'package_release', String(id));
    res.json({ ok: true });
  });

  return r;
}
