/**
 * 兼职人员（管理员）：按组织分组，展示每人的采集时长（按真实录音时长，即 WAV 文件时长）。
 * 实际时长只算管理员审核通过的任务包；待审核、录制中的单独列出。管理员可以调整兼职所属组织。
 */
import { Router } from 'express';
import ExcelJS from 'exceljs';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { expireOverdue } from '../packageLife';
import { CURRENT } from './batches';
import { intParams } from '../params';
import { cappedInRange } from '../workerQuota';
import { destroyUserSessions } from '../auth/session';
import { reopenPackage } from '../packageLife';
import { orgLabel, workerChange } from '../workerChanges';

const PHONE_RE = /^1[0-9]{10}$/;
const GENDER_CN: Record<string, string> = { male: '男', female: '女' };
/** 批量操作的 id 列表 */
const idList = (v: unknown): number[] => (Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : []);

export function workersRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('admin'));
  intParams(r, 'id');

  r.get('/', async (req, res) => {
    await expireOverdue(ctx.db);
    const orgId = req.query.orgId ? Number(req.query.orgId) : null;
    const rows = await ctx.db.query(
      `select u.id, u.display_name as "displayName", u.phone, u.gender, u.age, u.active, u.can_review as "canReview", u.created_at as "createdAt",
              u.home_province as "homeProvince", u.home_city as "homeCity", u.home_county as "homeCounty", u.loc_source as "locSource",
              u.occupation, o.id as "orgId", o.name as "orgName",
              coalesce(st.recordings, 0) as recordings,
              coalesce(st.settled_sec, 0) as "settledSec",
              coalesce(st.settled_voice, 0) as "settledVoiceSec",
              coalesce(st.review_sec, 0) as "reviewSec",
              coalesce(st.active_sec, 0) as "activeSec",
              coalesce(st.forced, 0) as forced,
              (select count(*) from sy_recordings f where f.recorder_id = u.id and f.status = 'machine_failed') as "failedTakes",
              (select count(*) from sy_packages p where p.claimed_by = u.id and p.status = 'claimed') as "activePackages",
              (select count(*) from sy_packages p where p.claimed_by = u.id and p.status = 'submitted') as "reviewPackages",
              (select count(*) from sy_packages p where p.claimed_by = u.id and p.status = 'approved') as "approvedPackages",
              (select count(*) from sy_package_claims pc where pc.user_id = u.id and pc.outcome = 'expired') as "expiredPackages",
              st.last_at as "lastRecordedAt",
              -- 正式批次有效发声：已提交待审 + 已通过（账号上限按这个算）
              (select coalesce(sum(c.voice_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id join sy_batches b on b.id = p.batch_id
                where c.recorder_id = u.id and c.status in ${CURRENT} and b.phase = '正式') as "formalUsedSec",
              $2 as "formalCapSec",
              (select count(*) from sy_client_rejections cr where cr.recorder_id = u.id) as "clientRejected",
              (select coalesce(sum(cr.duration_sec), 0) from sy_client_rejections cr where cr.recorder_id = u.id) as "clientRejectedSec"
         from sy_users u
         left join sy_organizations o on o.id = u.org_id
         left join (
           select c.recorder_id, count(*) as recordings,
                  sum(c.duration_sec) filter (where c.status = 'approved') as settled_sec,
                  sum(c.voice_sec) filter (where c.status = 'approved') as settled_voice,
                  sum(c.duration_sec) filter (where c.status = 'pending_review' and p.status = 'submitted') as review_sec,
                  sum(c.duration_sec) filter (where c.status = 'pending_review' and p.status = 'claimed') as active_sec,
                  count(*) filter (where c.forced) as forced, max(c.created_at) as last_at
             from sy_recordings c left join sy_packages p on p.id = c.package_id
            where c.status in ${CURRENT} group by c.recorder_id
         ) st on st.recorder_id = u.id
        where u.role = 'recorder' and ($1 is null or u.org_id = $1)
        order by o.name nulls last, coalesce(st.settled_sec, 0) desc, u.id`,
      [orgId, ctx.config.maxWorkerFormalSec],
    );
    res.json(rows.rows);
  });

  /** 调整所属组织（可批量）。orgId 为 null 表示移出组织 */
  r.post('/move', async (req, res) => {
    const ids: number[] = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    const orgId = req.body?.orgId === null || req.body?.orgId === '' ? null : Number(req.body?.orgId);
    if (!ids.length) return res.status(400).json({ error: '请选择兼职' });
    if (orgId !== null) {
      if (!Number.isInteger(orgId) || !(await ctx.db.query('select 1 from sy_organizations where id = $1', [orgId])).rows.length) {
        return res.status(400).json({ error: '组织不存在' });
      }
    }
    const before = (await ctx.db.query<{ id: number; org_id: number | null; org: string | null }>(
      `select u.id, u.org_id, o.name as org from sy_users u left join sy_organizations o on o.id = u.org_id where u.id in (select value from json_each($1)) and u.role = 'recorder'`, [ids],
    )).rows.filter((x) => (x.org_id === null ? null : Number(x.org_id)) !== orgId);
    const toName = orgId === null ? null : (await ctx.db.query<{ name: string }>('select name from sy_organizations where id = $1', [orgId])).rows[0]?.name ?? null;
    await ctx.db.tx(async (q) => {
      for (const x of before) {
        await q.query('update sy_user_profiles set org_id = $2 where id = $1', [x.id, orgId]);
        await workerChange(q, Number(x.id), 'org', `从${orgLabel(x.org)}调到${orgLabel(toName)}`, req.user!.id);
      }
    });
    await audit(ctx.db, req.user!.id, 'worker_move', ids.join(','), { orgId });
    res.json({ moved: before.length });
  });

  /**
   * 批量停用 / 启用。停用：不能登录、不能录音，立即下线；reclaim = true 时同时收回他们进行中的任务包（重新开放给别人领，已录的不计时长）。
   * 不收回的话，包会等到超时才放出来。
   */
  r.post('/active', async (req, res) => {
    const ids = idList(req.body?.ids);
    const on = req.body?.active;
    if (!ids.length) return res.status(400).json({ error: '请选择兼职' });
    if (typeof on !== 'boolean') return res.status(400).json({ error: '参数 active 不正确' });
    const reclaim = !on && req.body?.reclaim === true;
    const people = (await ctx.db.query<{ id: number; name: string }>(
      `select id, display_name as name from sy_users where id in (select value from json_each($1)) and role = 'recorder' and active <> $2`, [ids, on],
    )).rows;
    let reclaimed = 0;
    await ctx.db.tx(async (q) => {
      for (const p of people) {
        await q.query('update sy_user_profiles set active = $2 where id = $1', [p.id, on]);
        let note = '';
        if (reclaim) {
          const pk = (await q.query<{ id: number }>(`select id from sy_packages where claimed_by = $1 and status = 'claimed'`, [p.id])).rows;
          let n = 0;
          for (const k of pk) if (await reopenPackage(q, Number(k.id), 'reclaimed', ['claimed'])) n++;
          reclaimed += n;
          if (n) note = `，收回进行中的任务包 ${n} 个`;
        }
        await workerChange(q, Number(p.id), 'active', on ? '启用账号' : `停用账号${note}`, req.user!.id);
      }
    });
    if (!on) for (const p of people) await destroyUserSessions(ctx.db, Number(p.id));
    await audit(ctx.db, req.user!.id, on ? 'worker_enable' : 'worker_disable', people.map((p) => p.id).join(','), { reclaim, reclaimed });
    res.json({ changed: people.length, reclaimed });
  });

  /** 批量开 / 关审核权限 */
  r.post('/review', async (req, res) => {
    const ids = idList(req.body?.ids);
    if (!ids.length) return res.status(400).json({ error: '请选择兼职' });
    if (typeof req.body?.canReview !== 'boolean') return res.status(400).json({ error: '参数 canReview 不正确' });
    const on = req.body.canReview as boolean;
    const people = (await ctx.db.query<{ id: number }>(
      `select id from sy_users where id in (select value from json_each($1)) and role = 'recorder' and can_review <> $2`, [ids, on],
    )).rows;
    await ctx.db.tx(async (q) => {
      for (const p of people) {
        await q.query('update sy_user_profiles set can_review = $2 where id = $1', [p.id, on]);
        await workerChange(q, Number(p.id), 'review', on ? '开通审核权限' : '关闭审核权限', req.user!.id);
      }
    });
    await audit(ctx.db, req.user!.id, 'worker_review', people.map((p) => p.id).join(','), { canReview: on });
    res.json({ changed: people.length });
  });

  /** 改基本信息：姓名、性别、年龄、职业、手机号（手机号就是登录账号，改了以后用新手机号登录） */
  r.patch('/:id/info', async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body ?? {};
    const cur = (await ctx.db.query<{ name: string; phone: string; gender: string | null; age: number | null; occupation: string | null }>(
      `select display_name as name, phone, gender, age, occupation from sy_users where id = $1 and role = 'recorder'`, [id],
    )).rows[0];
    if (!cur) return res.status(404).json({ error: '兼职不存在' });
    const name = b.displayName === undefined ? cur.name : String(b.displayName).trim();
    const phone = b.phone === undefined ? cur.phone : String(b.phone).trim();
    const gender = b.gender === undefined ? cur.gender : b.gender;
    const age = Number(b.age === undefined ? cur.age : b.age);
    const occupation = b.occupation === undefined ? cur.occupation : String(b.occupation).trim().slice(0, 30);
    if (!name || name.length > 20) return res.status(400).json({ error: '请填写姓名（20 字以内）' });
    if (!PHONE_RE.test(phone)) return res.status(400).json({ error: '请填写 11 位手机号' });
    if (gender !== 'male' && gender !== 'female') return res.status(400).json({ error: '请选择性别' });
    if (!Number.isInteger(age) || age < 20 || age > 90) return res.status(400).json({ error: '年龄要在 20 到 90 岁之间' });
    if (phone !== cur.phone) {
      const dup = await ctx.db.query('select 1 from users where username = $1 and id <> $2 union all select 1 from sy_user_profiles where phone = $1 and id <> $2', [phone, id]);
      if (dup.rows.length) return res.status(409).json({ error: '这个手机号已经被别的账号用了' });
    }
    const diff: string[] = [];
    if (name !== cur.name) diff.push(`姓名 ${cur.name} → ${name}`);
    if (phone !== cur.phone) diff.push(`手机号 ${cur.phone} → ${phone}`);
    if (gender !== cur.gender) diff.push(`性别 ${GENDER_CN[cur.gender ?? ''] ?? '—'} → ${GENDER_CN[gender]}`);
    if (age !== cur.age) diff.push(`年龄 ${cur.age ?? '—'} → ${age}`);
    if ((occupation || null) !== (cur.occupation || null)) diff.push(`职业 ${cur.occupation || '—'} → ${occupation || '—'}`);
    if (!diff.length) return res.json({ ok: true, changed: false });
    try {
      await ctx.db.tx(async (q) => {
        await q.query('update users set name = $2, username = $3 where id = $1', [id, name, phone]);
        await q.query('update sy_user_profiles set phone = $2, gender = $3, age = $4, occupation = $5 where id = $1', [id, phone, gender, age, occupation || null]);
        await workerChange(q, id, 'info', diff.join('；'), req.user!.id);
      });
    } catch (err) {
      if (/unique/i.test(String((err as Error).message))) return res.status(409).json({ error: '这个手机号已经被别的账号用了' });
      throw err;
    }
    await audit(ctx.db, req.user!.id, 'worker_info_update', String(id), { diff });
    res.json({ ok: true, changed: true });
  });

  /** 变动记录（新的在上） */
  r.get('/:id/changes', async (req, res) => {
    const id = Number(req.params.id);
    const rows = (await ctx.db.query(
      `select w.id, w.kind, w.summary, w.created_at as "createdAt", case when w.created_by = w.user_id then '本人' else coalesce(u.display_name, u.username) end as "byName"
         from sy_worker_changes w left join sy_users u on u.id = w.created_by
        where w.user_id = $1 order by w.created_at desc, w.id desc limit 200`, [id],
    )).rows;
    res.json(rows);
  });

  /** 审核权限开关（仅对兼职生效）：开了之后能进审核工作台，审核任务包、改方言文本、维护正字表 */
  r.patch('/:id/review', async (req, res) => {
    const id = Number(req.params.id);
    if (typeof req.body?.canReview !== 'boolean') return res.status(400).json({ error: '参数 canReview 不正确' });
    const on = req.body.canReview as boolean;
    // 审核权限存在拾音档案 sy_user_profiles 上（账号表是平台的）；姓名从视图 sy_users 取
    const u = await ctx.db.query(`update sy_user_profiles set can_review = $2 where id = $1 and role = 'recorder' returning id`, [id, on]);
    if (!u.rows.length) return res.status(404).json({ error: '兼职不存在' });
    const name = (await ctx.db.query<{ name: string }>('select display_name as name from sy_users where id = $1', [id])).rows[0]?.name ?? '';
    await workerChange(ctx.db, id, 'review', on ? '开通审核权限' : '关闭审核权限', req.user!.id);
    await audit(ctx.db, req.user!.id, 'worker_review', String(id), { canReview: on, name });
    res.json({ ok: true, canReview: on });
  });

  /** 管理员替兼职改家乡（填错了、搬家了）。和兼职自己改一样：有进行中的任务包时不能改，先让他提交或收回 */
  r.patch('/:id/home', async (req, res) => {
    const id = Number(req.params.id);
    const p = String(req.body?.homeProvince ?? '').trim().slice(0, 30);
    const c = String(req.body?.homeCity ?? '').trim().slice(0, 30);
    const k = String(req.body?.homeCounty ?? '').trim().slice(0, 30);
    if (!p || !k) return res.status(400).json({ error: '请选择省、市、区县' });
    const u = await ctx.db.query<{ name: string; old: string }>(
      `select display_name as name, concat(home_province, home_city, home_county) as old from sy_users where id = $1 and role = 'recorder'`, [id]);
    if (!u.rows.length) return res.status(404).json({ error: '兼职不存在' });
    const active = await ctx.db.query(`select 1 from sy_packages where claimed_by = $1 and status = 'claimed'`, [id]);
    if (active.rows.length) {
      return res.status(409).json({ error: `${u.rows[0].name} 还有进行中的任务包，等他提交，或在“任务包审核 → 进行中”里收回后再改家乡` });
    }
    await ctx.db.query(`update sy_user_profiles set home_province = $2, home_city = $3, home_county = $4, loc_source = 'manual' where id = $1`, [id, p, c, k]);
    await workerChange(ctx.db, id, 'home', `家乡 ${u.rows[0].old || '—'} → ${p}${c === p ? '' : c}${k}`, req.user!.id);
    await audit(ctx.db, req.user!.id, 'worker_home_update', String(id), { from: u.rows[0].old, to: `${p}${c}${k}` });
    res.json({ ok: true });
  });

  /**
   * 结算表（Excel）：每个兼职的实际时长等，给财务结算用。
   * from / to（YYYY-MM-DD，北京时间，含两端）按任务包“审核通过的时间”筛选实际时长；不填就是全部。
   * 待审核、录制中是导出那一刻的情况，不受日期影响。orgId 同列表（none = 未分组）。
   */
  r.get('/settlement.xlsx', async (req, res) => {
    await expireOverdue(ctx.db);
    const qs = req.query as Record<string, string | undefined>;
    const day = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00+08:00`)) ? v : null);
    const from = day(qs.from);
    const to = day(qs.to);
    if ((qs.from && !from) || (qs.to && !to)) return res.status(400).json({ error: '日期格式应为 2026-12-01' });
    if (from && to && from > to) return res.status(400).json({ error: '开始日期不能晚于结束日期' });
    const fromAt = from ? new Date(`${from}T00:00:00+08:00`) : null;
    const toAt = to ? new Date(Date.parse(`${to}T00:00:00+08:00`) + 86400_000) : null;
    const noOrg = qs.orgId === 'none';
    const orgId = !noOrg && qs.orgId && /^[0-9]+$/.test(qs.orgId) ? Number(qs.orgId) : null;
    const orgName = orgId ? (await ctx.db.query<{ name: string }>('select name from sy_organizations where id = $1', [orgId])).rows[0]?.name : null;
    if (orgId && !orgName) return res.status(400).json({ error: '组织不存在' });

    const inRange = `($1 is null or p.reviewed_at >= $1) and ($2 is null or p.reviewed_at < $2)`;
    const people = await ctx.db.query<Record<string, any>>(
      `select u.id, u.display_name as name, u.phone, u.gender, u.age, u.active, o.name as org,
              u.home_province as prov, u.home_city as city, u.home_county as county,
              coalesce(a.sec, 0) as sec, coalesce(a.voice, 0) as voice, coalesce(a.n, 0) as n,
              coalesce(a.forced, 0) as forced, coalesce(a.packs, 0) as packs,
              (select coalesce(sum(cr.duration_sec), 0) from sy_client_rejections cr where cr.recorder_id = u.id) as rejected_sec,
              (select count(*) from sy_client_rejections cr where cr.recorder_id = u.id) as rejected_n,
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id
                where c.recorder_id = u.id and c.status = 'pending_review' and p.status = 'submitted') as review,
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id
                where c.recorder_id = u.id and c.status = 'pending_review' and p.status = 'claimed') as recording,
              (select count(*) from sy_package_claims pc where pc.user_id = u.id and pc.outcome = 'expired') as expired,
              -- 正式批次已通过的有效发声：区间开始前累计、到区间末尾累计（账号上限按审核通过先后封顶）
              (select coalesce(sum(c.voice_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id join sy_batches b on b.id = p.batch_id
                where c.recorder_id = u.id and c.status = 'approved' and p.status = 'approved' and b.phase = '正式' and $1 is not null and p.reviewed_at < $1) as formal_before,
              (select coalesce(sum(c.voice_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id join sy_batches b on b.id = p.batch_id
                where c.recorder_id = u.id and c.status = 'approved' and p.status = 'approved' and b.phase = '正式' and ($2 is null or p.reviewed_at < $2)) as formal_until
         from sy_users u
         left join sy_organizations o on o.id = u.org_id
         left join (
           select c.recorder_id, sum(c.duration_sec) as sec, sum(c.voice_sec) as voice, count(*) as n,
                  count(*) filter (where c.forced) as forced, count(distinct c.package_id) as packs
             from sy_recordings c join sy_packages p on p.id = c.package_id
            where c.status = 'approved' and p.status = 'approved' and ${inRange}
            group by c.recorder_id
         ) a on a.recorder_id = u.id
        where u.role = 'recorder' and (($3 is null and not $4) or u.org_id = $3 or ($4 and u.org_id is null))
        order by o.name nulls last, coalesce(a.sec, 0) desc, u.id`,
      [fromAt, toAt, orgId, noOrg],
    );
    const packs = await ctx.db.query<Record<string, any>>(
      `select u.display_name as name, u.phone, o.name as org, b.name as batch, g.province, g.city, g.county, p.seq, p.size,
              p.reviewed_at as reviewed, count(c.id) as n,
              coalesce(sum(c.duration_sec), 0) as sec, coalesce(sum(c.voice_sec), 0) as voice,
              count(c.id) filter (where c.forced) as forced
         from sy_packages p
         join sy_users u on u.id = p.claimed_by left join sy_organizations o on o.id = u.org_id
         join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id
         join sy_recordings c on c.package_id = p.id and c.status = 'approved' and c.recorder_id = u.id
        where p.status = 'approved' and ${inRange} and (($3 is null and not $4) or u.org_id = $3 or ($4 and u.org_id is null))
        group by p.id, u.id, o.name, b.name, g.province, g.city, g.county
        order by o.name nulls last, u.display_name, p.reviewed_at`,
      [fromAt, toAt, orgId, noOrg],
    );

    const h = (s: number) => Math.round((s / 3600) * 10000) / 10000;
    const m = (s: number) => Math.round((s / 60) * 100) / 100;
    const bj = (d: Date | string | null) => (d ? new Date(new Date(d).getTime() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : '');
    const range = from || to ? `${from ?? '最早'} 至 ${to ?? '今天'}（按审核通过时间）` : '全部（不限日期）';
    const scope = noOrg ? '未分组' : orgName ?? '全部组织';

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('结算汇总');
    ws.addRow([`兼职时长结算表 · ${scope} · ${range}`]).font = { bold: true, size: 13 };
    ws.addRow([`导出时间 ${bj(new Date())}（北京时间）。实际时长＝审核通过的录音的音频文件时长之和；待审核、录制中为导出时的情况，不计入实际时长。正式批次每个账号有效发声累计最多 ${ctx.config.maxWorkerFormalSec / 3600} 小时，超出部分不计入结算（按审核通过先后累计）。`]);
    ws.addRow([]);
    const head = ['姓名', '手机号', '组织', '省', '市', '区县', '实际时长（小时）', '实际时长（分钟）', '其中有效发声（小时）',
      '正式有效发声（小时）', `计入结算（小时，账号上限 ${ctx.config.maxWorkerFormalSec / 3600} 小时）`,
      '通过任务包数', '通过录音条数', '其中强制提交', '待审核（小时）', '录制中（小时）', '超时次数', '账号状态', '甲方退回条数（已扣除）', '甲方退回时长（小时，已扣除）'];
    const hr = ws.addRow(head);
    hr.font = { bold: true };
    hr.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } }; });
    const t = { sec: 0, voice: 0, formal: 0, counted: 0, packs: 0, n: 0, forced: 0, review: 0, recording: 0, expired: 0, rejected_n: 0, rejected_sec: 0 };
    for (const w of people.rows) {
      w.formal = Math.max(0, w.formal_until - w.formal_before);
      w.counted = cappedInRange(w.formal_before, w.formal_until, ctx.config.maxWorkerFormalSec);
      ws.addRow([w.name, w.phone, w.org ?? '未分组', w.prov ?? '', w.city ?? '', w.county ?? '', h(w.sec), m(w.sec), h(w.voice), h(w.formal), h(w.counted),
        w.packs, w.n, w.forced, h(w.review), h(w.recording), w.expired, w.active ? '正常' : '已停用', w.rejected_n, h(w.rejected_sec)]);
      for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += Number(w[k]) || 0;
    }
    const tr = ws.addRow([`合计 ${people.rows.length} 人`, '', '', '', '', '', h(t.sec), m(t.sec), h(t.voice), h(t.formal), h(t.counted), t.packs, t.n, t.forced, h(t.review), h(t.recording), t.expired, '', t.rejected_n, h(t.rejected_sec)]);
    tr.font = { bold: true };
    ws.columns.forEach((col, i) => { col.width = [10, 14, 14, 10, 10, 10, 16, 16, 18, 18, 26, 12, 12, 12, 14, 14, 10, 10, 18, 22][i] ?? 12; });
    ws.getColumn(2).numFmt = '@';
    ws.views = [{ state: 'frozen', ySplit: 4 }];

    const ps = wb.addWorksheet('通过的任务包明细');
    const ph = ps.addRow(['姓名', '手机号', '组织', '批次', '省', '市', '区县', '包号', '句数', '通过录音条数', '时长（分钟）', '有效发声（分钟）', '强制提交', '审核通过时间']);
    ph.font = { bold: true };
    for (const p of packs.rows) {
      ps.addRow([p.name, p.phone, p.org ?? '未分组', p.batch, p.province, p.city, p.county, p.seq, p.size, p.n, m(p.sec), m(p.voice), p.forced, bj(p.reviewed)]);
    }
    ps.columns.forEach((col, i) => { col.width = [10, 14, 14, 24, 10, 10, 10, 8, 8, 12, 12, 14, 10, 18][i] ?? 12; });
    ps.views = [{ state: 'frozen', ySplit: 1 }];

    // 甲方退回明细（不限日期）：这些录音已作废，不在上面的实际时长里
    const rej = await ctx.db.query<Record<string, any>>(
      `select w.display_name as name, w.phone, o.name as org, b.name as batch, g.province, g.city, g.county, r.audio_id, r.text_dialect,
              r.duration_sec, r.reason, r.created_at, cu.display_name as by
         from sy_client_rejections r
         join sy_users w on w.id = r.recorder_id left join sy_organizations o on o.id = w.org_id
         join sy_batches b on b.id = r.batch_id left join sy_regions g on g.id = r.region_id left join sy_users cu on cu.id = r.created_by
        where (($1 is null and not $2) or w.org_id = $1 or ($2 and w.org_id is null))
        order by o.name nulls last, w.display_name, r.created_at`,
      [orgId, noOrg],
    );
    const rs = wb.addWorksheet('甲方退回明细');
    rs.addRow(['姓名', '手机号', '组织', '批次', '省', '市', '区县', '音频编号', '方言文本', '时长（秒）', '退回原因', '退回时间', '操作人']).font = { bold: true };
    for (const x of rej.rows) {
      rs.addRow([x.name, x.phone, x.org ?? '未分组', x.batch, x.province, x.city, x.county, x.audio_id, x.text_dialect, Math.round(Number(x.duration_sec) * 1000) / 1000, x.reason, bj(x.created_at), x.by]);
    }
    rs.columns.forEach((col, i) => { col.width = [10, 14, 14, 24, 10, 10, 10, 40, 30, 10, 30, 18, 10][i] ?? 12; });
    rs.getColumn(2).numFmt = '@';
    rs.views = [{ state: 'frozen', ySplit: 1 }];

    const name = `兼职时长结算_${scope}_${from || to ? `${from ?? ''}~${to ?? ''}` : '全部'}.xlsx`;
    await audit(ctx.db, req.user!.id, 'settlement_export', scope, { from, to, people: people.rows.length });
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="settlement.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.end(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  return r;
}
