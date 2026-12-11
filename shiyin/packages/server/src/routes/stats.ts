/**
 * 数据大屏（管理员）：站在平台管理者的角度看进度、人力、质量、审核效率和交付。
 *
 * 口径（与兼职列表、结算表一致）：
 *   - 实际时长 = 审核通过的录音的音频文件时长；有效发声 = voice_sec（去掉首尾静音）；
 *   - 录制中 = 还没提交的包里已录的；待审核 = 已提交没审的；
 *   - 已交付 = 在有效导出里；已推甲方 = 所在交付包已上传到甲方 OSS；
 *   - 审核退回句 = 审核打回重录作废的录音；机检不过 = 兼职录了但机检没过、没提交的录音；
 *   - 甲方退回的录音已作废，不在上面这些时长里，单独列条数和时长。
 * 筛选：批次（batchId）、阶段（phase）、组织（orgId，none = 未分组）作用于所有数据；
 *       日期（from / to，北京时间 YYYY-MM-DD，含两端，默认近 30 天）只作用于“期间”指标和每日趋势。
 * 汇总在 JS 里做（SQL 只按 兼职 × 区县 分组取数），口径统一，也方便下钻。
 */
import { Router } from 'express';
import ExcelJS from 'exceljs';
import { addDemo, AGE_GROUPS, ageGroupOf, demoCheck, emptyDemo, type Demo } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { platformNow, type Queryable } from '../db';
import { requireReviewer } from '../auth/session';
import { intParams } from '../params';
import { presenceOf } from '../reviewPresence';

export interface StatsFilter { batchId: number | null; phase: string | null; orgId: number | null; noOrg: boolean; from: string; to: string; fromAt: Date; toAt: Date }

const DAY = 86400_000;
const bjDay = (d: Date | string | number) => new Date(new Date(d).getTime() + 8 * 3600_000).toISOString().slice(0, 10);
const okDay = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00+08:00`)) ? v : null);

export function parseStatsFilter(q: Record<string, unknown>): StatsFilter {
  const b = Number(q.batchId);
  const phase = q.phase === '试录' || q.phase === '正式' ? q.phase : null;
  const noOrg = q.orgId === 'none';
  const o = Number(q.orgId);
  let to = okDay(q.to) ?? bjDay(Date.now());
  let from = okDay(q.from) ?? bjDay(Date.parse(`${to}T00:00:00+08:00`) - 29 * DAY);
  if (from > to) [from, to] = [to, from];
  // 最多一年，避免每日序列太长
  if (Date.parse(to) - Date.parse(from) > 366 * DAY) from = bjDay(Date.parse(`${to}T00:00:00+08:00`) - 365 * DAY);
  return {
    batchId: Number.isInteger(b) && b > 0 ? b : null, phase, orgId: !noOrg && Number.isInteger(o) && o > 0 ? o : null, noOrg,
    from, to, fromAt: new Date(`${from}T00:00:00+08:00`), toAt: new Date(Date.parse(`${to}T00:00:00+08:00`) + DAY),
  };
}

/** 批次 / 阶段条件（b = batches 别名） */
const BATCH = `($1 is null or b.id = $1) and ($2 is null or b.phase = $2)`;
/** 组织条件（u = users 别名） */
const ORG = `(($3 is null and not $4) or u.org_id = $3 or ($4 and u.org_id is null))`;
const args = (f: StatsFilter) => [f.batchId, f.phase, f.orgId, f.noOrg, f.fromAt, f.toAt];
/** 只传 SQL 里用到的参数（按出现的编号重新编号）：PG 不允许有没用到、推不出类型的参数 */
function compact(sql: string, params: unknown[]): [string, unknown[]] {
  const used = [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((x, y) => x - y);
  const map = new Map(used.map((n, i) => [n, i + 1]));
  return [sql.replace(/\$(\d+)/g, (_m, n) => `$${map.get(Number(n))}`), used.map((n) => params[n - 1])];
}
const Q = <T = Record<string, any>>(db: Queryable, sql: string, params: unknown[]) => db.query<T>(...compact(sql, params));

type N = Record<string, number>;
const NUM_KEYS = ['recordings', 'validSec', 'approved', 'approvedSec', 'voiceSec', 'reviewSec', 'activeSec', 'exportedSec', 'pushedSec', 'pushedVoiceSec', 'forced',
  'reviewRejected', 'machineFailed', 'periodRecordedSec', 'periodApprovedSec', 'rejected', 'rejectedSec'] as const;
const zero = (): N => Object.fromEntries(NUM_KEYS.map((k) => [k, 0]));
function add(into: N, from: N) {
  for (const k of NUM_KEYS) into[k] = (into[k] ?? 0) + (Number(from[k]) || 0);
}

/** 兼职 × 区县：录音相关的数（当前有效录音 + 审核退回 + 机检不过 + 期间） */
async function cross(db: Queryable, f: StatsFilter) {
  const rows = (await Q(db,
    `select c.recorder_id as uid, c.region_id as gid,
            count(*) filter (where c.status in ('pending_review', 'approved')) as recordings,
            coalesce(sum(c.duration_sec) filter (where c.status in ('pending_review', 'approved')), 0) as "validSec",
            count(*) filter (where c.status = 'approved') as approved,
            coalesce(sum(c.duration_sec) filter (where c.status = 'approved'), 0) as "approvedSec",
            coalesce(sum(c.voice_sec) filter (where c.status = 'approved'), 0) as "voiceSec",
            coalesce(sum(c.duration_sec) filter (where c.status = 'pending_review' and k.status = 'submitted'), 0) as "reviewSec",
            coalesce(sum(c.duration_sec) filter (where c.status = 'pending_review' and k.status = 'claimed'), 0) as "activeSec",
            coalesce(sum(c.duration_sec) filter (where c.status in ('pending_review', 'approved') and c.exported_at is not null), 0) as "exportedSec",
            coalesce(sum(c.duration_sec) filter (where c.status in ('pending_review', 'approved') and exists (select 1 from sy_batch_export_items i join sy_exports e on e.id = i.export_id
                    where i.recording_id = c.id and e.status = 'done' and e.oss_status = 'done')), 0) as "pushedSec",
            coalesce(sum(c.voice_sec) filter (where c.status in ('pending_review', 'approved') and exists (select 1 from sy_batch_export_items i join sy_exports e on e.id = i.export_id
                    where i.recording_id = c.id and e.status = 'done' and e.oss_status = 'done')), 0) as "pushedVoiceSec",
            count(*) filter (where c.status in ('pending_review', 'approved') and c.forced) as forced,
            count(*) filter (where c.status = 'rejected' and r.id is null) as "reviewRejected",
            count(*) filter (where c.status = 'machine_failed') as "machineFailed",
            coalesce(sum(c.duration_sec) filter (where c.status in ('pending_review', 'approved') and c.created_at >= $5 and c.created_at < $6), 0) as "periodRecordedSec",
            coalesce(sum(c.duration_sec) filter (where c.status = 'approved' and k.status = 'approved' and k.reviewed_at >= $5 and k.reviewed_at < $6), 0) as "periodApprovedSec",
            count(r.id) as rejected, coalesce(sum(r.duration_sec), 0) as "rejectedSec",
            min(c.created_at) filter (where c.status in ('pending_review', 'approved')) as "firstAt",
            max(c.created_at) filter (where c.status in ('pending_review', 'approved')) as "lastAt"
       from sy_recordings c
       join sy_packages k on k.id = c.package_id join sy_batches b on b.id = k.batch_id join sy_users u on u.id = c.recorder_id
       left join sy_client_rejections r on r.recording_id = c.id
      where ${BATCH} and ${ORG}
      group by c.recorder_id, c.region_id`,
    args(f),
  )).rows;
  return rows.map((r) => ({ ...r, uid: Number(r.uid), gid: Number(r.gid) })) as Array<Record<string, any> & { uid: number; gid: number }>;
}

export async function statsOverview(db: Queryable, f: StatsFilter) {
  const a = args(f);
  const xs = await cross(db, f);

  // ---------- 区县 ----------
  const regionRows = (await Q(db,
    `select g.id, g.province, g.city, g.county, g.area, g.dialect,
            (select count(*) from sy_users u where u.role = 'recorder' and u.active and u.home_province = g.province and u.home_county = g.county and ${ORG}) as registered
       from sy_regions g order by g.province_py, g.city_py, g.county_py`,
    a,
  )).rows;
  const sentences = new Map((await Q<{ gid: number; total: number; done: number }>(db,
    `select s.region_id as gid, count(*) as total, count(*) filter (where s.status = 'done') as done
       from sy_sentences s join sy_batches b on b.id = s.batch_id where s.status <> 'disabled' and ${BATCH} group by s.region_id`,
    a,
  )).rows.map((r) => [Number(r.gid), r]));
  // 任务包状态：未领取（已发布 / 未发布）、录制中、待审核、已通过；组织筛选时只看这个组织的人领的包（没人领的照常算）
  const pkgRows = (await Q<{ gid: number; uid: number | null; status: string; published: boolean; n: number; returned: number; overdue: number }>(db,
    `select k.region_id as gid, k.claimed_by as uid, k.status, k.published, count(*) as n,
            count(*) filter (where k.returned_count > 0) as returned,
            count(*) filter (where k.status = 'claimed' and k.deadline_at is not null and k.deadline_at < now()) as overdue
       from sy_packages k join sy_batches b on b.id = k.batch_id left join sy_users u on u.id = k.claimed_by
      where ${BATCH} and (k.claimed_by is null or ${ORG}) and k.size > 0
      group by k.region_id, k.claimed_by, k.status, k.published`,
    a,
  )).rows;

  const counties = regionRows.map((g) => {
    const c: Record<string, any> = { ...g, ...zero(), recorders: 0, sentences: 0, recorded: 0, pkgOpen: 0, pkgUnpublished: 0, pkgClaimed: 0, pkgSubmitted: 0, pkgApproved: 0, pkgReturned: 0, pkgApprovedReturned: 0, pkgOverdue: 0, lastAt: null };
    const s = sentences.get(Number(g.id));
    c.sentences = s?.total ?? 0;
    c.recorded = s?.done ?? 0;
    return c;
  });
  const byG = new Map(counties.map((c) => [Number(c.id), c]));
  for (const x of xs) {
    const c = byG.get(x.gid);
    if (!c) continue;
    add(c, x);
    if (x.recordings) c.recorders++;
    if (x.lastAt && (!c.lastAt || new Date(x.lastAt) > new Date(c.lastAt))) c.lastAt = x.lastAt;
  }
  for (const p of pkgRows) {
    const c = byG.get(Number(p.gid));
    if (!c) continue;
    if (p.status === 'open') c[p.published ? 'pkgOpen' : 'pkgUnpublished'] += p.n;
    else if (p.status === 'claimed') c.pkgClaimed += p.n;
    else if (p.status === 'submitted') c.pkgSubmitted += p.n;
    else if (p.status === 'approved') {
      c.pkgApproved += p.n;
      c.pkgApprovedReturned += p.returned;
    }
    c.pkgReturned += p.returned;
    c.pkgOverdue += p.overdue;
  }
  const countiesShown = counties.filter((c) => c.registered || c.recordings || c.sentences || c.rejected || c.reviewRejected || c.machineFailed);

  // ---------- 兼职 ----------
  const users = (await Q(db,
    `select u.id, u.display_name as name, u.phone, u.gender, u.age, u.active, u.org_id as "orgId", o.name as "orgName", u.created_at as "createdAt",
            u.home_province as "homeProvince", u.home_city as "homeCity", u.home_county as "homeCounty"
       from sy_users u left join sy_organizations o on o.id = u.org_id
      where u.role = 'recorder' and ${ORG}`,
    a,
  )).rows;
  const workers: Array<Record<string, any>> = users.map((u) => ({ ...u, ...zero(), counties: [] as number[], firstAt: null as string | null, lastAt: null as string | null, pkgClaimed: 0, pkgSubmitted: 0, pkgApproved: 0, pkgReturned: 0, pkgOverdue: 0 }));
  const byU = new Map(workers.map((w) => [Number(w.id), w]));
  for (const x of xs) {
    const w = byU.get(x.uid);
    if (!w) continue;
    add(w as unknown as N, x);
    if (x.recordings) w.counties.push(x.gid);
    if (x.firstAt && (!w.firstAt || new Date(x.firstAt) < new Date(w.firstAt))) w.firstAt = x.firstAt;
    if (x.lastAt && (!w.lastAt || new Date(x.lastAt) > new Date(w.lastAt))) w.lastAt = x.lastAt;
  }
  for (const p of pkgRows) {
    const w = p.uid ? byU.get(Number(p.uid)) : undefined;
    if (!w) continue;
    if (p.status === 'claimed') w.pkgClaimed += p.n;
    else if (p.status === 'submitted') w.pkgSubmitted += p.n;
    else if (p.status === 'approved') w.pkgApproved += p.n;
    w.pkgReturned += p.returned;
    w.pkgOverdue += p.overdue;
  }
  workers.sort((x, y) => y.approvedSec - x.approvedSec || x.id - y.id);

  // ---------- 发音人结构：每个区县按有效录音时长（录制中 + 待审核 + 已通过）分年龄段、性别，人数另计 ----------
  for (const c of counties) c.demo = { sec: emptyDemo(), people: emptyDemo() };
  for (const x of xs) {
    const c = byG.get(x.gid);
    const v = Number(x.validSec) || 0;
    if (!c || !v) continue;
    const u = byU.get(x.uid) as { age?: number | null; gender?: string | null } | undefined;
    addDemo(c.demo.sec, u, v);
    addDemo(c.demo.people, u, 1);
  }

  // ---------- 组织 ----------
  const orgMap = new Map<string, Record<string, any>>();
  for (const w of workers) {
    const key = w.orgName ?? '未分组';
    const o = orgMap.get(key) ?? { id: w.orgId ?? 'none', name: key, workers: 0, recorders: 0, active7: 0, ...zero() };
    o.workers++;
    if (w.recordings) o.recorders++;
    if (w.lastAt && Date.now() - new Date(w.lastAt).getTime() < 7 * DAY) o.active7++;
    add(o, w as unknown as N);
    orgMap.set(key, o);
  }
  const orgs = [...orgMap.values()].sort((x, y) => y.approvedSec - x.approvedSec);

  // ---------- 每日趋势（期间） ----------
  const series = new Map<string, Record<string, number>>();
  for (let t = f.fromAt.getTime(); t < f.toAt.getTime(); t += DAY) {
    series.set(bjDay(t), { recordedSec: 0, recordings: 0, recorders: 0, approvedSec: 0, pkgSubmitted: 0, pkgApproved: 0, pkgReturned: 0, joined: 0, rejected: 0 });
  }
  const put = (rows: Array<Record<string, any>>, map: Record<string, string>) => {
    for (const r of rows) {
      const d = series.get(r.day);
      if (d) for (const [from, to] of Object.entries(map)) d[to] += Number(r[from]) || 0;
    }
  };
  const dayOf = (col: string) => `substr(ts_add(${col}, 28800), 1, 10)`;
  put((await Q(db,
    `select ${dayOf('c.created_at')} as day, count(*) as n, coalesce(sum(c.duration_sec), 0) as sec, count(distinct c.recorder_id) as people
       from sy_recordings c join sy_packages k on k.id = c.package_id join sy_batches b on b.id = k.batch_id join sy_users u on u.id = c.recorder_id
      where c.status in ('pending_review', 'approved') and c.created_at >= $5 and c.created_at < $6 and ${BATCH} and ${ORG} group by 1`, a,
  )).rows as Array<Record<string, any>>, { n: 'recordings', sec: 'recordedSec', people: 'recorders' });
  put((await Q(db,
    `select ${dayOf('k.reviewed_at')} as day, count(distinct k.id) as n, coalesce(sum(c.duration_sec), 0) as sec
       from sy_packages k join sy_batches b on b.id = k.batch_id join sy_users u on u.id = k.claimed_by
       left join sy_recordings c on c.package_id = k.id and c.status = 'approved'
      where k.status = 'approved' and k.reviewed_at >= $5 and k.reviewed_at < $6 and ${BATCH} and ${ORG} group by 1`, a,
  )).rows as Array<Record<string, any>>, { n: 'pkgApproved', sec: 'approvedSec' });
  put((await Q(db,
    `select ${dayOf('k.submitted_at')} as day, count(*) as n
       from sy_packages k join sy_batches b on b.id = k.batch_id join sy_users u on u.id = k.claimed_by
      where k.submitted_at >= $5 and k.submitted_at < $6 and ${BATCH} and ${ORG} group by 1`, a,
  )).rows as Array<Record<string, any>>, { n: 'pkgSubmitted' });
  put((await Q(db,
    `select ${dayOf('u.created_at')} as day, count(*) as n from sy_users u
      where u.role = 'recorder' and u.created_at >= $5 and u.created_at < $6 and ${ORG} group by 1`, a,
  )).rows as Array<Record<string, any>>, { n: 'joined' });
  put((await Q(db,
    `select ${dayOf('r.created_at')} as day, count(*) as n from sy_client_rejections r join sy_batches b on b.id = r.batch_id join sy_users u on u.id = r.recorder_id
      where r.created_at >= $5 and r.created_at < $6 and ${BATCH} and ${ORG} group by 1`, a,
  )).rows as Array<Record<string, any>>, { n: 'rejected' });

  // ---------- 审核（期间）：按审计日志统计每个审核人通过 / 打回 / 作废了多少，以及每天的 ----------
  const logs = await reviewLogs(db, f, null);
  const pkgIds = [...new Set(logs.flatMap((l) => String(l.target).split(',').map(Number).filter((n) => n > 0)))];
  // durationSec：包里有效录音（待审核 + 已通过）的音频总长，算审核员的“审核时长”
  const pkgInfo = new Map((pkgIds.length ? (await Q<{ id: number; size: number; ok: boolean; durationSec: number }>(db,
    `select k.id, k.size, (${BATCH} and (k.claimed_by is null or ${ORG})) as ok,
            (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = k.id and c.status in ('pending_review', 'approved')) as "durationSec"
       from sy_packages k join sy_batches b on b.id = k.batch_id left join sy_users u on u.id = k.claimed_by where k.id in (select value from json_each($7))`,
    [...a, pkgIds],
  )).rows : []).map((p) => [Number(p.id), p]));
  const revMap = new Map<number, Record<string, any>>();
  const revDays = new Map<string, { day: string; uid: number; approved: number; approvedSentences: number; approvedSec: number; returned: number; returnedSentences: number }>();
  for (const l of logs) {
    const ids = String(l.target).split(',').map(Number).filter((n) => pkgInfo.get(n)?.ok);
    if (!ids.length) continue;
    const r = revMap.get(l.user_id) ?? { id: l.user_id, name: l.name ?? `#${l.user_id}`, approved: 0, approvedSentences: 0, approvedSec: 0, returned: 0, returnedSentences: 0, voided: 0, firstAt: l.at, lastAt: l.at };
    const d = typeof l.detail === 'string' ? JSON.parse(l.detail) : l.detail;
    const dk = `${bjDay(l.at)}|${l.user_id}`;
    const day = revDays.get(dk) ?? { day: bjDay(l.at), uid: l.user_id, approved: 0, approvedSentences: 0, approvedSec: 0, returned: 0, returnedSentences: 0 };
    if (l.action === 'package_approve') {
      const n = ids.reduce((s, id) => s + (pkgInfo.get(id)?.size ?? 0), 0);
      const sec = ids.reduce((s, id) => s + (Number(pkgInfo.get(id)?.durationSec) || 0), 0);
      r.approved += ids.length;
      r.approvedSentences += n;
      r.approvedSec += sec;
      day.approved += ids.length;
      day.approvedSentences += n;
      day.approvedSec += sec;
    } else if (l.action === 'package_return') {
      r.returned++;
      r.returnedSentences += Number(d?.rejected) || 0;
      day.returned++;
      day.returnedSentences += Number(d?.rejected) || 0;
    } else r.voided++;
    revDays.set(dk, day);
    r.lastAt = l.at;
    revMap.set(l.user_id, r);
  }
  const reviewers = [...revMap.values()].sort((x, y) => y.approved - x.approved);
  /** 每天每个审核员：通过 / 打回了多少（有操作的天才有） */
  const reviewerDays = [...revDays.values()].sort((x, y) => (x.day < y.day ? 1 : x.day > y.day ? -1 : x.uid - y.uid));

  // 待审积压：已提交没审的包，按提交时间
  const backlogRows = (await Q(db,
    `select k.id, k.seq, k.name, k.size, k.region_id as "regionId", k.submitted_at as "submittedAt", k.returned_count as "returnedCount", b.name as "batchName",
            g.city, g.province, g.county, u.display_name as "workerName",
            case when k.returned_count > 0 then k.reviewed_by end as "lastReviewerId", case when k.returned_count > 0 then lr.display_name end as "lastReviewer",
            (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = k.id and c.status = 'pending_review') as "durationSec"
       from sy_packages k join sy_batches b on b.id = k.batch_id join sy_regions g on g.id = k.region_id left join sy_users u on u.id = k.claimed_by
       left join sy_users lr on lr.id = k.reviewed_by
      where k.status = 'submitted' and ${BATCH} and (k.claimed_by is null or ${ORG})
      order by k.submitted_at limit 500`,
    a,
  )).rows;
  const pres = presenceOf(backlogRows.map((b) => Number(b.id)));
  const backlog: Array<Record<string, any>> = backlogRows.map((b) => ({ ...b, reviewing: (pres.get(Number(b.id)) ?? []).map((v) => v.name) }));
  // 期间审完的包：提交到审完平均等了多久
  const waits = (await Q<{ s: string; r: string }>(db,
    `select k.submitted_at as s, k.reviewed_at as r
       from sy_packages k join sy_batches b on b.id = k.batch_id left join sy_users u on u.id = k.claimed_by
      where k.status = 'approved' and k.submitted_at is not null and k.reviewed_at >= $5 and k.reviewed_at < $6 and ${BATCH} and (k.claimed_by is null or ${ORG})`,
    a,
  )).rows.map((w) => (new Date(w.r).getTime() - new Date(w.s).getTime()) / 1000).filter((x) => x >= 0);
  const wait = { n: waits.length, avg: waits.length ? waits.reduce((x, y) => x + y, 0) / waits.length : null, max: waits.length ? Math.max(...waits) : null };

  // ---------- 交付：导出记录（含上传甲方 OSS） ----------
  const exportsList = (await Q(db,
    `select e.id, e.created_at as "createdAt", e.status, e.audio_count as "audioCount", e.voice_sec as "voiceSec", e.bytes,
            e.options, e.region_ids as "regionIds", e.oss_status as "ossStatus", e.oss_finished_at as "ossFinishedAt", e.oss_total as "ossTotal",
            b.name as "batchName", cu.display_name as "createdBy", (select coalesce(sum(c.duration_sec), 0) from sy_batch_export_items i join sy_recordings c on c.id = i.recording_id where i.export_id = e.id) as "durationSec"
       from sy_exports e join sy_batches b on b.id = e.batch_id left join sy_users cu on cu.id = e.created_by
      where e.kind = 'batch' and e.status <> 'voided' and ${BATCH}
      order by e.id desc limit 100`,
    a,
  )).rows;

  // ---------- 总计 ----------
  const T: N = zero();
  for (const c of counties) add(T, c);
  const sum = (l: Array<Record<string, any>>, k: string) => l.reduce((s, x) => s + (Number(x[k]) || 0), 0);
  const now = Date.now();
  const recorders = workers.filter((w) => w.recordings);
  const totals = {
    ...T,
    workers: workers.filter((w) => w.active).length,
    recorders: recorders.length,
    active7: workers.filter((w) => w.lastAt && now - new Date(w.lastAt).getTime() < 7 * DAY).length,
    active30: workers.filter((w) => w.lastAt && now - new Date(w.lastAt).getTime() < 30 * DAY).length,
    neverRecorded: workers.filter((w) => w.active && !w.recordings).length,
    joinedInPeriod: workers.filter((w) => w.createdAt && new Date(w.createdAt) >= f.fromAt && new Date(w.createdAt) < f.toAt).length,
    avgApprovedSecPerRecorder: recorders.length ? T.approvedSec / recorders.length : 0,
    counties: counties.filter((c) => c.recordings).length,
    countiesWithTask: counties.filter((c) => c.sentences).length,
    sentences: sum(counties, 'sentences'),
    recorded: sum(counties, 'recorded'),
    pkgOpen: sum(counties, 'pkgOpen'), pkgUnpublished: sum(counties, 'pkgUnpublished'), pkgClaimed: sum(counties, 'pkgClaimed'),
    pkgSubmitted: sum(counties, 'pkgSubmitted'), pkgApproved: sum(counties, 'pkgApproved'), pkgReturned: sum(counties, 'pkgReturned'), pkgApprovedReturned: sum(counties, 'pkgApprovedReturned'), pkgOverdue: sum(counties, 'pkgOverdue'),
    backlogOldestAt: backlog[0]?.submittedAt ?? null,
    reviewWaitAvgSec: wait?.avg ?? null, reviewWaitMaxSec: wait?.max ?? null, reviewedInPeriod: wait?.n ?? 0,
    reviewApprovedInPeriod: sum(reviewers, 'approved'), reviewReturnedInPeriod: sum(reviewers, 'returned'),
  };
  return {
    filter: { batchId: f.batchId, phase: f.phase, orgId: f.noOrg ? 'none' : f.orgId, from: f.from, to: f.to },
    totals, counties: countiesShown, workers, orgs, reviewers, reviewerDays, backlog, exports: exportsList,
    days: [...series.entries()].map(([day, v]) => ({ day, ...v })) as Array<Record<string, any>>,
    /** 兼职 × 区县明细：前端下钻（某区县有哪些人、某人在哪些区县）用 */
    cross: xs.filter((x) => x.recordings || x.rejected || x.reviewRejected).map((x) => ({ uid: x.uid, gid: x.gid, recordings: x.recordings, approvedSec: x.approvedSec, voiceSec: x.voiceSec, reviewSec: x.reviewSec, activeSec: x.activeSec, rejected: x.rejected, lastAt: x.lastAt })),
    generatedAt: new Date().toISOString(),
  };
}

/** 期间的审核操作（通过 / 打回 / 作废）；userId 为空 = 所有人 */
async function reviewLogs(db: Queryable, f: StatsFilter, userId: number | null) {
  return (await Q<{ user_id: number; name: string; action: string; target: string; detail: any; at: string }>(db,
    `select l.actor_id as user_id, coalesce(u.display_name, u.username) as name, replace(l.action, 'shiyin.', '') as action, l.target, l.detail, l.created_at as at
       from audit_log l left join sy_users u on u.id = l.actor_id
      where l.action in ('shiyin.package_approve', 'shiyin.package_return', 'shiyin.package_void') and l.created_at >= $5 and l.created_at < $6 and ($7 is null or l.actor_id = $7)
      order by l.created_at, l.id`,
    [...args(f).slice(0, 4), platformNow(f.fromAt), platformNow(f.toAt), userId],
  )).rows;
}

/** 下钻：一个审核员期间里每一次通过 / 打回 / 作废了哪个包，以及每天的数 */
async function reviewerDetail(db: Queryable, f: StatsFilter, userId: number) {
  const user = (await Q<{ id: number; name: string; role: string }>(db, 'select id, coalesce(display_name, username) as name, role from sy_users where id = $1', [userId])).rows[0];
  if (!user) return null;
  const logs = await reviewLogs(db, f, userId);
  const ids = [...new Set(logs.flatMap((l) => String(l.target).split(',').map(Number).filter((n) => n > 0)))];
  const a = [...args(f), ids];
  const pk = new Map((ids.length ? (await Q(db,
    `select k.id, k.seq, k.name, k.size, k.status, k.returned_count as "returnedCount", k.region_id as "regionId", b.name as "batchName",
            g.province, g.city, g.county, u.id as "workerId", u.display_name as "workerName", (${BATCH} and (k.claimed_by is null or ${ORG})) as ok,
            (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = k.id and c.status in ('pending_review', 'approved')) as "durationSec"
       from sy_packages k join sy_batches b on b.id = k.batch_id join sy_regions g on g.id = k.region_id left join sy_users u on u.id = k.claimed_by
      where k.id in (select value from json_each($7))`,
    a,
  )).rows : []).map((p) => [Number(p.id), p]));
  const actions: Array<Record<string, any>> = [];
  const days = new Map<string, { day: string; approved: number; approvedSentences: number; approvedSec: number; returned: number; returnedSentences: number; voided: number }>();
  for (const l of logs) {
    const d = typeof l.detail === 'string' ? JSON.parse(l.detail) : l.detail;
    const list = String(l.target).split(',').map(Number).filter((n) => pk.get(n)?.ok);
    for (const id of list) {
      const p = pk.get(id)!;
      const kind = l.action === 'package_approve' ? 'approve' : l.action === 'package_return' ? 'return' : 'void';
      const sentences = kind === 'approve' ? Number(p.size) : kind === 'return' ? Number(d?.rejected) || 0 : 0;
      actions.push({ at: l.at, kind, sentences, note: kind === 'return' ? String(d?.note ?? d?.reason ?? '') : '', ...p, ok: undefined });
      const day = days.get(bjDay(l.at)) ?? { day: bjDay(l.at), approved: 0, approvedSentences: 0, approvedSec: 0, returned: 0, returnedSentences: 0, voided: 0 };
      if (kind === 'approve') {
        day.approved++;
        day.approvedSentences += sentences;
        day.approvedSec += Number(p.durationSec) || 0;
      } else if (kind === 'return') {
        day.returned++;
        day.returnedSentences += sentences;
      } else day.voided++;
      days.set(day.day, day);
    }
  }
  return { user, actions: actions.reverse(), days: [...days.values()].sort((x, y) => (x.day < y.day ? 1 : -1)) };
}

/** 下钻：一个区县的任务包和每日趋势 */
async function countyDetail(db: Queryable, f: StatsFilter, regionId: number) {
  const a = [...args(f), regionId];
  const region = (await Q(db, 'select id, province, city, county, area, dialect from sy_regions where id = $7', a)).rows[0];
  if (!region) return null;
  const packages = (await Q(db,
    `select k.id, k.seq, k.name, k.status, k.published, k.size, k.returned_count as "returnedCount", b.name as "batchName", b.id as "batchId",
            k.claimed_at as "claimedAt", k.submitted_at as "submittedAt", k.reviewed_at as "reviewedAt", k.deadline_at as "deadlineAt",
            u.id as "workerId", u.display_name as "workerName", o.name as "orgName", rv.display_name as "reviewerName",
            (select count(*) from sy_sentences s where s.package_id = k.id and s.status = 'done') as recorded,
            (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = k.id and c.status in ('pending_review', 'approved')) as "durationSec",
            (select coalesce(sum(c.voice_sec), 0) from sy_recordings c where c.package_id = k.id and c.status in ('pending_review', 'approved')) as "voiceSec",
            (select count(*) from sy_client_rejections r where r.from_package_id = k.id) as rejected
       from sy_packages k join sy_batches b on b.id = k.batch_id
       left join sy_users u on u.id = k.claimed_by left join sy_organizations o on o.id = u.org_id left join sy_users rv on rv.id = k.reviewed_by
      where k.region_id = $7 and k.size > 0 and ${BATCH} and (k.claimed_by is null or ${ORG})
      order by b.id desc, k.seq`,
    a,
  )).rows;
  const days = (await Q(db,
    `select substr(ts_add(c.created_at, 28800), 1, 10) as day, coalesce(sum(c.duration_sec), 0) as sec, count(distinct c.recorder_id) as people
       from sy_recordings c join sy_packages k on k.id = c.package_id join sy_batches b on b.id = k.batch_id join sy_users u on u.id = c.recorder_id
      where c.region_id = $7 and c.status in ('pending_review', 'approved') and c.created_at >= $5 and c.created_at < $6 and ${BATCH} and ${ORG}
      group by 1 order by 1`,
    a,
  )).rows;
  return { region, packages, days };
}

/** 下钻：一个兼职的任务包、甲方退回、审核退回 */
async function workerDetail(db: Queryable, f: StatsFilter, userId: number) {
  const a = [f.batchId, f.phase, f.fromAt, f.toAt, userId];
  const B2 = `($1 is null or b.id = $1) and ($2 is null or b.phase = $2)`;
  const user = (await Q(db,
    `select u.id, u.display_name as name, u.phone, u.gender, u.age, u.active, u.created_at as "createdAt", o.name as "orgName",
            u.home_province as "homeProvince", u.home_city as "homeCity", u.home_county as "homeCounty"
       from sy_users u left join sy_organizations o on o.id = u.org_id where u.id = $5 and u.role = 'recorder'`, a,
  )).rows[0];
  if (!user) return null;
  const packages = (await Q(db,
    `select k.id, k.seq, k.name, k.status, k.size, k.returned_count as "returnedCount", b.name as "batchName",
            g.city, g.province, g.county, k.claimed_at as "claimedAt", k.submitted_at as "submittedAt", k.reviewed_at as "reviewedAt",
            (select count(*) from sy_recordings c where c.package_id = k.id and c.recorder_id = $5 and c.status in ('pending_review', 'approved')) as recordings,
            (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = k.id and c.recorder_id = $5 and c.status in ('pending_review', 'approved')) as "durationSec",
            (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = k.id and c.recorder_id = $5 and c.status = 'approved') as "approvedSec",
            (select count(*) from sy_recordings c where c.package_id = k.id and c.recorder_id = $5 and c.status = 'rejected'
               and not exists (select 1 from sy_client_rejections r where r.recording_id = c.id)) as "reviewRejected"
       from sy_packages k join sy_batches b on b.id = k.batch_id join sy_regions g on g.id = k.region_id
      where ${B2} and (k.claimed_by = $5 or exists (select 1 from sy_recordings c where c.package_id = k.id and c.recorder_id = $5))
      order by coalesce(k.claimed_at, k.submitted_at) desc nulls last, k.id desc
      limit 500`,
    a,
  )).rows;
  const rejections = (await Q(db,
    `select r.audio_id as "audioId", r.text_dialect as text, r.duration_sec as "durationSec", r.reason, r.created_at as "createdAt", b.name as "batchName"
       from sy_client_rejections r join sy_batches b on b.id = r.batch_id where r.recorder_id = $5 and ${B2} order by r.created_at desc limit 500`, a,
  )).rows;
  const days = (await Q(db,
    `select substr(ts_add(c.created_at, 28800), 1, 10) as day, coalesce(sum(c.duration_sec), 0) as sec, count(*) as n
       from sy_recordings c join sy_packages k on k.id = c.package_id join sy_batches b on b.id = k.batch_id
      where c.recorder_id = $5 and c.status in ('pending_review', 'approved') and c.created_at >= $3 and c.created_at < $4 and ${B2}
      group by 1 order by 1`, a,
  )).rows;
  return { user, packages, rejections, days };
}

export function statsRouter(ctx: AppCtx) {
  const r = Router();
  // 管理员和审核员（qc 账号，或开了审核权限的兼职）都能看
  r.use(requireReviewer());
  intParams(r, 'id');
  const F = (req: { query: unknown }) => parseStatsFilter(req.query as Record<string, unknown>);

  r.get('/overview', async (req, res) => {
    res.json(await statsOverview(ctx.db, F(req)));
  });
  r.get('/county/:id', async (req, res) => {
    const d = await countyDetail(ctx.db, F(req), Number(req.params.id));
    if (!d) return res.status(404).json({ error: '区县不存在' });
    res.json(d);
  });
  r.get('/worker/:id', async (req, res) => {
    const d = await workerDetail(ctx.db, F(req), Number(req.params.id));
    if (!d) return res.status(404).json({ error: '兼职不存在' });
    res.json(d);
  });
  r.get('/reviewer/:id', async (req, res) => {
    const d = await reviewerDetail(ctx.db, F(req), Number(req.params.id));
    if (!d) return res.status(404).json({ error: '审核员不存在' });
    res.json(d);
  });
  r.get('/options', async (_req, res) => {
    res.json({
      batches: (await ctx.db.query(`select id, name, phase from sy_batches order by id desc`)).rows,
      orgs: (await ctx.db.query(`select id, name from sy_organizations order by name`)).rows,
    });
  });

  /** 同样的数据导出 Excel，方便填报 */
  r.get('/overview.xlsx', async (req, res) => {
    const f = F(req);
    const d = await statsOverview(ctx.db, f);
    const h = (s: number) => Math.round((Number(s) / 3600) * 100) / 100;
    const bj = (v: unknown) => (v ? new Date(new Date(v as string).getTime() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : '');
    const pct = (x: number, y: number) => (y ? `${Math.round((x / y) * 1000) / 10}%` : '');
    const batchName = f.batchId ? (await ctx.db.query<{ name: string }>('select name from sy_batches where id = $1', [f.batchId])).rows[0]?.name ?? `#${f.batchId}` : null;
    const orgName = f.noOrg ? '未分组' : f.orgId ? (await ctx.db.query<{ name: string }>('select name from sy_organizations where id = $1', [f.orgId])).rows[0]?.name : null;
    const scope = [batchName ?? '全部批次', f.phase ?? '', orgName ?? ''].filter(Boolean).join(' · ');
    const wb = new ExcelJS.Workbook();
    const sheet = (name: string, head: string[], rows: unknown[][], widths: number[]) => {
      const ws = wb.addWorksheet(name);
      ws.addRow([`${name} · ${scope} · 期间 ${f.from} 至 ${f.to} · 导出时间 ${bj(new Date())}（北京时间）· 时长单位：小时`]).font = { bold: true };
      ws.addRow(head).font = { bold: true };
      for (const r of rows) ws.addRow(r);
      ws.columns.forEach((c, i) => (c.width = widths[i] ?? 12));
      ws.views = [{ state: 'frozen', ySplit: 2 }];
      return ws;
    };
    /** 区县的年龄段、性别列：时长、占比、是否达标 */
    const demoCols = (validSec: number, dm: Demo | undefined) => {
      const x = dm ?? emptyDemo();
      const k = demoCheck(x);
      const why = [...k.ages.filter((a) => !a.ok).map((a) => `${a.name} ${pct(a.value, k.ageKnown)}（要求 ${Math.round(a.lo * 100)}%～${Math.round(a.hi * 100)}%）`),
        ...(k.gender.ok ? [] : [`单一性别 ${pct(Math.max(x.male, x.female), k.genderKnown)}（要求不超过 70%）`])];
      return [h(validSec), ...AGE_GROUPS.map((g) => h(x[g.key])), h(x.ageUnknown), ...AGE_GROUPS.map((g) => pct(x[g.key], k.ageKnown)),
        h(x.male), h(x.female), pct(x.male, k.genderKnown), pct(x.female, k.genderKnown),
        !k.ageKnown && !k.genderKnown ? '' : why.length ? `不达标：${why.join('；')}` : '达标'];
    };
    const t = d.totals as Record<string, number>;
    sheet('总览', ['指标', '数值'], [
      ['在用兼职', t.workers], ['录过音的兼职', t.recorders], ['近 7 天录过音', t.active7], ['近 30 天录过音', t.active30], ['注册后还没录过', t.neverRecorded], ['期间新注册', t.joinedInPeriod],
      ['有任务的区县', t.countiesWithTask], ['有录音的区县', t.counties],
      ['句子总数', t.sentences], ['已录句子', t.recorded], ['句子进度', pct(t.recorded, t.sentences)],
      ['录制中（小时）', h(t.activeSec)], ['待审核（小时）', h(t.reviewSec)], ['实际时长（小时）', h(t.approvedSec)], ['有效发声（小时）', h(t.voiceSec)],
      ['已交付（小时）', h(t.exportedSec)], ['已推甲方（小时）', h(t.pushedSec)], ['人均实际时长（小时）', h(t.avgApprovedSecPerRecorder)],
      ['期间录音（小时）', h(t.periodRecordedSec)], ['期间审核通过（小时）', h(t.periodApprovedSec)],
      ['任务包：未领取', t.pkgOpen], ['任务包：未发布', t.pkgUnpublished], ['任务包：录制中', t.pkgClaimed], ['任务包：待审核', t.pkgSubmitted], ['任务包：已通过', t.pkgApproved], ['任务包：被打回过', t.pkgReturned],
      ['审核退回句数', t.reviewRejected], ['机检不过次数', t.machineFailed], ['强制提交条数', t.forced], ['甲方退回句数', t.rejected], ['甲方退回（小时）', h(t.rejectedSec)],
      ['期间审核通过包数', t.reviewApprovedInPeriod], ['期间打回包数', t.reviewReturnedInPeriod], ['期间提交到审完平均（小时）', t.reviewWaitAvgSec == null ? '' : h(t.reviewWaitAvgSec)],
    ], [28, 16]);
    sheet('区县', ['省', '市', '区县', '片区', '注册兼职', '参与录音', '句子总数', '已录句子', '进度', '未领取包', '录制中包', '待审核包', '已通过包', '审核通过条数', '实际时长', '有效发声', '待审核', '录制中', '已交付', '已推甲方', '已推甲方有效发声', '审核退回句', '强制提交', '甲方退回条数', '甲方退回时长', '最近录音',
      '有效录音时长', ...AGE_GROUPS.map((g) => `${g.name}时长`), '年龄未填时长', ...AGE_GROUPS.map((g) => `${g.name}占比`), '男时长', '女时长', '男占比', '女占比', '年龄 / 性别（甲方要求）'],
      d.counties.map((c) => [c.province, c.city, c.county, c.area ?? '', c.registered, c.recorders, c.sentences, c.recorded, pct(c.recorded, c.sentences), c.pkgOpen + c.pkgUnpublished, c.pkgClaimed, c.pkgSubmitted, c.pkgApproved,
        c.approved, h(c.approvedSec), h(c.voiceSec), h(c.reviewSec), h(c.activeSec), h(c.exportedSec), h(c.pushedSec), h(c.pushedVoiceSec), c.reviewRejected, c.forced, c.rejected, h(c.rejectedSec), bj(c.lastAt), ...demoCols(c.validSec, c.demo?.sec)]),
      [10, 12, 12, 10, 10, 10, 10, 10, 8, 10, 10, 10, 10, 12, 10, 10, 10, 10, 10, 10, 14, 10, 10, 12, 12, 18, 12, 16, 16, 16, 12, 16, 16, 16, 10, 10, 10, 10, 40]);
    sheet('兼职', ['姓名', '手机号', '性别', '年龄', '年龄段', '组织', '家乡省', '家乡市', '家乡区县', '录音条数', '审核通过条数', '实际时长', '有效发声', '待审核', '录制中', '已推甲方', '期间录音', '期间通过', '通过包数', '被打回包数', '审核退回句', '机检不过', '强制提交', '甲方退回条数', '甲方退回时长', '首次录音', '最近录音', '注册时间', '账号状态'],
      d.workers.map((w) => [w.name, w.phone, w.gender === 'male' ? '男' : w.gender === 'female' ? '女' : '', w.age ?? '', AGE_GROUPS.find((g) => g.key === ageGroupOf(w.age))?.name ?? '', w.orgName ?? '未分组', w.homeProvince ?? '', w.homeCity ?? '', w.homeCounty ?? '', w.recordings, w.approved, h(w.approvedSec), h(w.voiceSec), h(w.reviewSec), h(w.activeSec), h(w.pushedSec), h(w.periodRecordedSec), h(w.periodApprovedSec),
        w.pkgApproved, w.pkgReturned, w.reviewRejected, w.machineFailed, w.forced, w.rejected, h(w.rejectedSec), bj(w.firstAt), bj(w.lastAt), bj(w.createdAt), w.active ? '正常' : '已停用']),
      [10, 14, 6, 6, 16, 14, 10, 10, 10, 10, 12, 10, 10, 10, 10, 10, 10, 10, 10, 12, 12, 10, 10, 12, 12, 18, 18, 18, 10]).getColumn(2).numFmt = '@';
    sheet('组织', ['组织', '兼职人数', '录过音', '近 7 天录过音', '实际时长', '有效发声', '待审核', '录制中', '已推甲方', '期间录音', '期间通过', '审核退回句', '甲方退回条数', '甲方退回时长'],
      d.orgs.map((o) => [o.name, o.workers, o.recorders, o.active7, h(o.approvedSec), h(o.voiceSec), h(o.reviewSec), h(o.activeSec), h(o.pushedSec), h(o.periodRecordedSec), h(o.periodApprovedSec), o.reviewRejected, o.rejected, h(o.rejectedSec)]),
      [16, 10, 10, 12, 10, 10, 10, 10, 10, 10, 10, 12, 12, 12]);
    sheet('审核（期间）', ['审核人', '通过包数', '通过句数', '审核时长（小时）', '打回次数', '打回句数', '作废包数', '最近一次'],
      d.reviewers.map((r) => [r.name, r.approved, r.approvedSentences, h(r.approvedSec), r.returned, r.returnedSentences, r.voided, bj(r.lastAt)]), [12, 10, 10, 14, 10, 10, 10, 18]);
    const revName = new Map(d.reviewers.map((r) => [r.id, r.name]));
    sheet('审核每日', ['日期', '审核人', '通过包数', '通过句数', '审核时长（小时）', '打回次数', '打回句数'],
      d.reviewerDays.map((x) => [x.day, revName.get(x.uid) ?? `#${x.uid}`, x.approved, x.approvedSentences, h(x.approvedSec), x.returned, x.returnedSentences]), [12, 12, 10, 10, 14, 10, 10]);
    sheet('每日', ['日期', '录音条数', '录音时长', '录音人数', '审核通过时长', '提交包数', '通过包数', '新注册兼职', '甲方退回句数'],
      d.days.map((x) => [x.day, x.recordings, h(x.recordedSec), x.recorders, h(x.approvedSec), x.pkgSubmitted, x.pkgApproved, x.joined, x.rejected]), [12, 10, 10, 10, 12, 10, 10, 12, 12]);
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="stats.xlsx"; filename*=UTF-8''${encodeURIComponent(`拾音数据汇总_${scope}_${f.from}~${f.to}.xlsx`)}`);
    res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  return r;
}
