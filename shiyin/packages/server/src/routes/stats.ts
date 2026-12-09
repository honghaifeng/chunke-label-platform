/**
 * 数据大屏（管理员）：按区县、兼职、组织、日期汇总人数和时长，方便填报数据、算进度。
 * 口径与兼职列表 / 结算表一致：
 *   - 实际时长 = 审核通过的录音的音频文件时长；有效发声 = voice_sec；
 *   - 待审核 = 已提交没审的；录制中 = 还没提交的包里已录的；
 *   - 已交付 = 在有效导出里的；已推甲方 = 所在导出已上传到甲方 OSS 的；
 *   - 甲方退回的录音已作废，不在上面这些时长里，单独列条数和时长。
 * 可按批次（batchId）或阶段（phase：试录 / 正式）筛选；人数里“注册”按兼职家乡区县算，“参与”按实际录过音算。
 */
import { Router } from 'express';
import ExcelJS from 'exceljs';
import type { AppCtx } from '../app';
import type { Queryable } from '../db';
import { requireUser } from '../auth/session';

interface Filter { batchId: number | null; phase: string | null }

function parseFilter(q: Record<string, unknown>): Filter {
  const b = Number(q.batchId);
  const phase = q.phase === '试录' || q.phase === '正式' ? q.phase : null;
  return { batchId: Number.isInteger(b) && b > 0 ? b : null, phase };
}

/** 当前有效的录音（待审核 + 已通过），带上是否已推甲方 */
const REC = `rec as (
  select c.recorder_id, c.region_id, c.status, k.status as pkg_status, c.duration_sec, c.voice_sec, c.exported_at, c.created_at,
         exists (select 1 from sy_batch_export_items i join sy_exports e on e.id = i.export_id
                  where i.recording_id = c.id and e.status = 'done' and e.oss_status = 'done') as pushed
    from sy_recordings c join sy_packages k on k.id = c.package_id join sy_batches b on b.id = k.batch_id
   where c.status in ('pending_review', 'approved') and ($1 is null or b.id = $1) and ($2 is null or b.phase = $2))`;
const REJ = `rej as (
  select r.recorder_id, r.region_id, r.duration_sec from sy_client_rejections r join sy_batches b on b.id = r.batch_id
   where ($1 is null or b.id = $1) and ($2 is null or b.phase = $2))`;

export async function statsOverview(db: Queryable, f: Filter) {
  const args = [f.batchId, f.phase];
  const counties = (await db.query<Record<string, any>>(
    `with ${REC}, ${REJ},
     sen as (
       select s.region_id, count(*) as total, count(*) filter (where s.status = 'done') as done
         from sy_sentences s join sy_batches b on b.id = s.batch_id
        where s.status <> 'disabled' and ($1 is null or b.id = $1) and ($2 is null or b.phase = $2)
        group by s.region_id),
     r as (
       select region_id, count(distinct recorder_id) as recorders,
              count(*) filter (where status = 'approved') as approved,
              coalesce(sum(duration_sec) filter (where status = 'approved'), 0) as "approvedSec",
              coalesce(sum(voice_sec) filter (where status = 'approved'), 0) as "voiceSec",
              coalesce(sum(duration_sec) filter (where status = 'pending_review' and pkg_status = 'submitted'), 0) as "reviewSec",
              coalesce(sum(duration_sec) filter (where status = 'pending_review' and pkg_status = 'claimed'), 0) as "activeSec",
              coalesce(sum(duration_sec) filter (where exported_at is not null), 0) as "exportedSec",
              coalesce(sum(duration_sec) filter (where pushed), 0) as "pushedSec",
              coalesce(sum(voice_sec) filter (where pushed), 0) as "pushedVoiceSec"
         from rec group by region_id),
     x as (select region_id, count(*) as n, coalesce(sum(duration_sec), 0) as sec from rej group by region_id)
     select g.id, g.province, g.city, g.county, g.area,
            (select count(*) from sy_users u where u.role = 'recorder' and u.active and u.home_province = g.province and u.home_county = g.county) as registered,
            coalesce(r.recorders, 0) as recorders, coalesce(r.approved, 0) as approved,
            coalesce(r."approvedSec", 0) as "approvedSec", coalesce(r."voiceSec", 0) as "voiceSec", coalesce(r."reviewSec", 0) as "reviewSec",
            coalesce(r."activeSec", 0) as "activeSec", coalesce(r."exportedSec", 0) as "exportedSec", coalesce(r."pushedSec", 0) as "pushedSec",
            coalesce(r."pushedVoiceSec", 0) as "pushedVoiceSec",
            coalesce(sen.total, 0) as sentences, coalesce(sen.done, 0) as recorded,
            coalesce(x.n, 0) as rejected, coalesce(x.sec, 0) as "rejectedSec"
       from sy_regions g
       left join r on r.region_id = g.id left join sen on sen.region_id = g.id left join x on x.region_id = g.id
      order by g.province_py, g.city_py, g.county_py`,
    args,
  )).rows.filter((c) => c.registered || c.recorders || c.sentences || c.rejected);

  const workers = (await db.query<Record<string, any>>(
    `with ${REC}, ${REJ},
     w as (
       select recorder_id, count(*) as recordings,
              count(*) filter (where status = 'approved') as approved,
              coalesce(sum(duration_sec) filter (where status = 'approved'), 0) as "approvedSec",
              coalesce(sum(voice_sec) filter (where status = 'approved'), 0) as "voiceSec",
              coalesce(sum(duration_sec) filter (where status = 'pending_review' and pkg_status = 'submitted'), 0) as "reviewSec",
              coalesce(sum(duration_sec) filter (where status = 'pending_review' and pkg_status = 'claimed'), 0) as "activeSec",
              coalesce(sum(duration_sec) filter (where pushed), 0) as "pushedSec",
              max(created_at) as "lastAt"
         from rec group by recorder_id),
     x as (select recorder_id, count(*) as n, coalesce(sum(duration_sec), 0) as sec from rej group by recorder_id)
     select u.id, u.display_name as name, u.phone, u.active, o.id as "orgId", o.name as "orgName",
            u.home_province as "homeProvince", u.home_city as "homeCity", u.home_county as "homeCounty", u.created_at as "createdAt",
            coalesce(w.recordings, 0) as recordings, coalesce(w.approved, 0) as approved, coalesce(w."approvedSec", 0) as "approvedSec",
            coalesce(w."voiceSec", 0) as "voiceSec", coalesce(w."reviewSec", 0) as "reviewSec", coalesce(w."activeSec", 0) as "activeSec",
            coalesce(w."pushedSec", 0) as "pushedSec", w."lastAt", coalesce(x.n, 0) as rejected, coalesce(x.sec, 0) as "rejectedSec"
       from sy_users u left join sy_organizations o on o.id = u.org_id
       left join w on w.recorder_id = u.id left join x on x.recorder_id = u.id
      where u.role = 'recorder'
      order by coalesce(w."approvedSec", 0) desc, u.id`,
    args,
  )).rows;

  // 近 30 天每天（北京时间）录了多少：按录音时间，当前有效的录音；以及新注册的兼职
  const daily = (await db.query<Record<string, any>>(
    `with ${REC}
     select substr(ts_add(c.created_at, 28800), 1, 10) as day, count(*) as recordings,
            coalesce(sum(c.duration_sec), 0) as sec, coalesce(sum(c.duration_sec) filter (where c.status = 'approved'), 0) as "approvedSec",
            count(distinct c.recorder_id) as recorders
       from rec c
      where c.created_at >= ts_add(now(), -2592000)
      group by 1 order by 1`,
    args,
  )).rows;
  const joined = (await db.query<{ day: string; n: number }>(
    `select substr(ts_add(created_at, 28800), 1, 10) as day, count(*) as n from sy_users
      where role = 'recorder' and created_at >= ts_add(now(), -2592000) group by 1`,
  )).rows;
  const joinedBy = new Map(joined.map((j) => [j.day, j.n]));
  const days: Array<Record<string, any>> = [];
  const byDay = new Map(daily.map((d) => [d.day, d]));
  for (let i = 29; i >= 0; i--) {
    const day = new Date(Date.now() + 8 * 3600_000 - i * 86400_000).toISOString().slice(0, 10);
    days.push({ day, recordings: 0, sec: 0, approvedSec: 0, recorders: 0, ...byDay.get(day), joined: joinedBy.get(day) ?? 0 });
  }

  // 组织：从兼职汇总
  const orgMap = new Map<string, Record<string, any>>();
  for (const w of workers) {
    const k = w.orgName ?? '未分组';
    const o = orgMap.get(k) ?? { name: k, workers: 0, recorders: 0, approvedSec: 0, voiceSec: 0, reviewSec: 0, activeSec: 0, pushedSec: 0, rejected: 0, rejectedSec: 0 };
    o.workers++;
    if (w.recordings) o.recorders++;
    for (const f of ['approvedSec', 'voiceSec', 'reviewSec', 'activeSec', 'pushedSec', 'rejected', 'rejectedSec']) o[f] += Number(w[f]) || 0;
    orgMap.set(k, o);
  }
  const orgs = [...orgMap.values()].sort((a, b) => b.approvedSec - a.approvedSec);

  const sum = (l: Array<Record<string, any>>, k: string) => l.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  const weekAgo = Date.now() - 7 * 86400_000;
  const totals = {
    workers: workers.filter((w) => w.active).length,
    recorders: workers.filter((w) => w.recordings).length,
    activeWeek: workers.filter((w) => w.lastAt && new Date(w.lastAt).getTime() >= weekAgo).length,
    counties: counties.filter((c) => c.recorders).length,
    approved: sum(counties, 'approved'),
    approvedSec: sum(counties, 'approvedSec'),
    voiceSec: sum(counties, 'voiceSec'),
    reviewSec: sum(counties, 'reviewSec'),
    activeSec: sum(counties, 'activeSec'),
    exportedSec: sum(counties, 'exportedSec'),
    pushedSec: sum(counties, 'pushedSec'),
    sentences: sum(counties, 'sentences'),
    recorded: sum(counties, 'recorded'),
    rejected: sum(counties, 'rejected'),
    rejectedSec: sum(counties, 'rejectedSec'),
  };
  return { totals, counties, workers, orgs, days, generatedAt: new Date().toISOString() };
}

export function statsRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('admin'));

  r.get('/overview', async (req, res) => {
    res.json(await statsOverview(ctx.db, parseFilter(req.query as Record<string, unknown>)));
  });

  r.get('/batches', async (_req, res) => {
    res.json((await ctx.db.query(`select id, name, phase from sy_batches order by id desc`)).rows);
  });

  /** 同样的数据导出 Excel（区县、兼职、组织、每日四张表），方便填报 */
  r.get('/overview.xlsx', async (req, res) => {
    const f = parseFilter(req.query as Record<string, unknown>);
    const d = await statsOverview(ctx.db, f);
    const h = (s: number) => Math.round((Number(s) / 3600) * 100) / 100;
    const bj = (v: unknown) => (v ? new Date(new Date(v as string).getTime() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : '');
    const batchName = f.batchId ? (await ctx.db.query<{ name: string }>('select name from sy_batches where id = $1', [f.batchId])).rows[0]?.name ?? `#${f.batchId}` : null;
    const scope = [batchName ?? '全部批次', f.phase ?? ''].filter(Boolean).join(' · ');
    const wb = new ExcelJS.Workbook();
    const sheet = (name: string, head: string[], rows: unknown[][], widths: number[]) => {
      const ws = wb.addWorksheet(name);
      ws.addRow([`${name} · ${scope} · 导出时间 ${bj(new Date())}（北京时间）· 时长单位：小时`]).font = { bold: true };
      ws.addRow(head).font = { bold: true };
      for (const r of rows) ws.addRow(r);
      ws.columns.forEach((c, i) => (c.width = widths[i] ?? 12));
      ws.views = [{ state: 'frozen', ySplit: 2 }];
      return ws;
    };
    sheet('区县', ['省', '市', '区县', '片区', '注册兼职', '参与录音', '句子总数', '已录句子', '进度', '审核通过条数', '实际时长', '有效发声', '待审核', '录制中', '已交付', '已推甲方', '已推甲方有效发声', '甲方退回条数', '甲方退回时长'],
      d.counties.map((c) => [c.province, c.city, c.county, c.area ?? '', c.registered, c.recorders, c.sentences, c.recorded, c.sentences ? `${Math.round((c.recorded / c.sentences) * 1000) / 10}%` : '',
        c.approved, h(c.approvedSec), h(c.voiceSec), h(c.reviewSec), h(c.activeSec), h(c.exportedSec), h(c.pushedSec), h(c.pushedVoiceSec), c.rejected, h(c.rejectedSec)]),
      [10, 12, 12, 10, 10, 10, 10, 10, 8, 12, 10, 10, 10, 10, 10, 10, 14, 12, 12]);
    sheet('兼职', ['姓名', '手机号', '组织', '家乡省', '家乡市', '家乡区县', '录音条数', '审核通过条数', '实际时长', '有效发声', '待审核', '录制中', '已推甲方', '甲方退回条数', '甲方退回时长', '最近录音', '注册时间', '账号状态'],
      d.workers.map((w) => [w.name, w.phone, w.orgName ?? '未分组', w.homeProvince ?? '', w.homeCity ?? '', w.homeCounty ?? '', w.recordings, w.approved, h(w.approvedSec), h(w.voiceSec), h(w.reviewSec), h(w.activeSec), h(w.pushedSec), w.rejected, h(w.rejectedSec), bj(w.lastAt), bj(w.createdAt), w.active ? '正常' : '已停用']),
      [10, 14, 14, 10, 10, 10, 10, 12, 10, 10, 10, 10, 10, 12, 12, 18, 18, 10]).getColumn(2).numFmt = '@';
    sheet('组织', ['组织', '兼职人数', '参与录音', '实际时长', '有效发声', '待审核', '录制中', '已推甲方', '甲方退回条数', '甲方退回时长'],
      d.orgs.map((o) => [o.name, o.workers, o.recorders, h(o.approvedSec), h(o.voiceSec), h(o.reviewSec), h(o.activeSec), h(o.pushedSec), o.rejected, h(o.rejectedSec)]),
      [16, 10, 10, 10, 10, 10, 10, 10, 12, 12]);
    sheet('每日（近 30 天）', ['日期', '录音条数', '录音时长', '其中已审核通过', '录音人数', '新注册兼职'],
      d.days.map((x) => [x.day, x.recordings, h(x.sec), h(x.approvedSec), x.recorders, x.joined]), [12, 10, 10, 14, 10, 12]);
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="stats.xlsx"; filename*=UTF-8''${encodeURIComponent(`拾音数据汇总_${scope}_${bj(new Date()).slice(0, 10)}.xlsx`)}`);
    res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  return r;
}
