/**
 * 需求批次（管理员）：导入甲方需求包 → 按区县每 N 句切任务包 → 发布给对应区县的兼职抢单 → 查看各包、各句的录音状态。
 */
import { diffText } from '@shiyin/shared';
import ExcelJS from 'exceljs';
import { Router } from 'express';
import multer from 'multer';
import type { AppCtx } from '../app';
import type { Queryable } from '../db';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { expandUploads, PackageError, parseAliPackage, splitPackages, type PackagePlan } from '../import/aliPackage';
import { dropData, stageData, takeData } from '../import/staging';
import { buildZip } from '../export/build';
import { normalizeBatchOptions, planBatchExport, summarizeBatchPlan, validateDelivery } from '../export/batchAudio';
import { clientReject, deliveredForPick, listClientRejections, matchClientReject, RejectError } from '../clientReject';
import { internalDetailWorkbook } from '../export/internalDetail';
import path from 'node:path';
import { expireOverdue, LifeError, reopenPackage, reviewApprove, reviewReturn, reviewVoid } from '../packageLife';
import { labelStatus, syncPackageToLabel } from '../labelBridge';
import { deletePackage, EditError, moveSentences, resplitBatch, splitPackage } from '../packageEdit';
import { LocalStore } from '../storage';
import { loadRegions, matchRegions } from '../regionMatch';
import { intParams } from '../params';
import { lastExportId, registerExport } from '../export/register';
import { withTextStats } from '../textStats';

const upload = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: 50 * 1024 * 1024, files: 5000, fieldSize: 2 * 1024 * 1024 },
});

/** 当前有效录音：机检通过、强制提交的都算；被重录替换的、机检不过没强制提交的不算 */
export const CURRENT = `('pending_review', 'approved')`;

/** 录音文件所在目录（推到标注平台时写绝对路径）；管理员审核和 /api/review 审核共用 */
export const labelFilesDir = (ctx: AppCtx) => (ctx.store instanceof LocalStore ? ctx.store.root : path.join(ctx.config.dataDir, 'files'));

export function batchesRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('admin'));
  // :id、:pid 都必须是整数，否则回 400（不让非数字传进 SQL 报 500）
  intParams(r, 'id', 'pid');

  /** 第一步：上传整个文件夹（多个文件 + paths）或 zip，解析出各区县的句子 */
  r.post('/import/preview', upload.array('files'), async (req, res) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (!files.length) return res.status(400).json({ error: '请选择需求包文件夹或 zip' });
    let paths: string[] = [];
    try {
      paths = JSON.parse(String(req.body?.paths ?? '[]'));
    } catch {
      /* 没给相对路径就用文件名 */
    }
    try {
      const expanded = expandUploads(files.map((f, i) => ({ path: paths[i] || f.originalname, bytes: new Uint8Array(f.buffer) })));
      const plan = parseAliPackage(expanded);
      const top = (paths[0] || files[0].originalname).split(/[\\/]/)[0].replace(/\.zip$/i, '');
      const token = stageData('batch', req.user!.id, plan, top);
      // 本区县以前批次已导入过的句子：导入时会跳过（甲方规定标注文本重复判无效），预览里先告诉管理员
      const counties = [];
      const known = await loadRegions(ctx.db);
      for (const c of plan.counties) {
        const g = matchRegions(known, c);
        const old = g.length !== 1 ? [] : (await ctx.db.query<{ t: string; batch: string | null }>(
          `select s.text_dialect as t, b.name as batch from sy_sentences s left join sy_batches b on b.id = s.batch_id where s.region_id = $1`, [g[0].id],
        )).rows;
        const seen = new Map(old.map((x) => [x.t, x.batch]));
        const hit = c.lines.filter((l) => seen.has(l.rawTranscript));
        counties.push({
          file: c.file, province: c.province, city: c.city, county: c.county, language: c.language,
          dir: [c.dialectPy, c.provincePy, c.cityPy, c.countyPy].filter(Boolean).join('/'),
          sentences: c.lines.length, duplicates: c.duplicates, sample: c.lines[0]?.rawTranscript ?? '',
          existing: hit.length,
          withRef: c.lines.filter((l) => l.refSec !== null).length,
          area: g.length === 1 ? g[0].area : '',
          existingBatches: [...new Set(hit.map((l) => seen.get(l.rawTranscript) ?? '（旧句子池）'))],
        });
      }
      res.json({
        token,
        suggestedName: top,
        counties,
        errors: plan.errors,
        ignored: plan.ignored.length,
      });
    } catch (err) {
      if (err instanceof PackageError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  /** 第二步：建批次、建区县（拼音以甲方为准）、写句子、切任务包 */
  r.post('/import/commit', async (req, res) => {
    const token = String(req.body?.token ?? '');
    const staged = takeData<PackagePlan>(token, 'batch', req.user!.id);
    if (!staged) return res.status(400).json({ error: '导入已过期，请重新选择文件' });
    const name = String(req.body?.name ?? '').trim();
    const phase = req.body?.phase === '试录' ? '试录' : '正式';
    const size = Number(req.body?.packageSize ?? 100);
    if (!name || name.length > 100) return res.status(400).json({ error: '请填写批次名称' });
    if (!Number.isInteger(size) || size < 1 || size > 1000) return res.status(400).json({ error: '每包句数需在 1～1000 之间' });

    const result = await ctx.db.tx(async (q) => {
      // 先算一遍去重后还剩多少句：一句新的都没有就不建批次（避免建出空批次）
      // 找区县的规则必须和下面实际写入完全一致（matchRegions 宽松匹配），否则两边算出的“新句子数”对不上。
      // 这里在内存里模拟写入过程：匹配到的区县改成需求包里的名称，匹配不到的当作新建（用负数临时 id），
      // 本次前面区县要写入的句子也算进“已有”，后面同一区县重复的不再算新句子
      let freshTotal = 0;
      const sim = await loadRegions(q);
      const texts = new Map<number, Set<string>>();
      let fakeId = 0;
      for (const c of staged.data.counties) {
        const known = matchRegions(sim, c);
        let regionId: number;
        if (known.length === 1) {
          regionId = known[0].id;
          Object.assign(known[0], { province: c.province, city: c.city, county: c.county });
        } else {
          regionId = --fakeId;
          sim.push({ id: regionId, province: c.province, city: c.city, county: c.county, area: '', dialect: c.language });
        }
        let existing = texts.get(regionId);
        if (!existing) {
          existing = regionId > 0
            ? new Set((await q.query<{ t: string }>('select text_dialect as t from sy_sentences where region_id = $1', [regionId])).rows.map((x) => x.t))
            : new Set<string>();
          texts.set(regionId, existing);
        }
        const fresh = c.lines.filter((l) => !existing.has(l.rawTranscript));
        freshTotal += fresh.length;
        for (const l of fresh) existing.add(l.rawTranscript);
      }
      if (!freshTotal) return null;
      const batch = (await q.query<{ id: number }>(
        `insert into sy_batches(name, phase, source_name, package_size, created_by) values ($1, $2, $3, $4, $5) returning id`,
        [name, phase, staged.filename, size, req.user!.id],
      )).rows[0];
      let sentences = 0;
      let packages = 0;
      let skipped = 0;
      for (const c of staged.data.counties) {
        // 已有的区县（包括先配置了片区、名称写法略有不同的）沿用，名称和拼音以甲方需求包为准；没有就新建
        const known = matchRegions(await loadRegions(q), c);
        const region = known.length === 1
          ? (await q.query<{ id: number }>(
            `update sy_regions set dialect = $2, dialect_py = $3, province = $4, province_py = $5, city = $6, city_py = $7, county = $8, county_py = $9
              where id = $1 returning id`,
            [known[0].id, c.language, c.dialectPy, c.province, c.provincePy, c.city, c.cityPy, c.county, c.countyPy],
          )).rows[0]
          : (await q.query<{ id: number }>(
            `insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py)
             values ($1, $2, $3, $4, $5, $6, $7, $8)
             on conflict (province, city, county) do update set
               dialect = excluded.dialect, dialect_py = excluded.dialect_py,
               province_py = excluded.province_py, city_py = excluded.city_py, county_py = excluded.county_py
             returning id`,
            [c.language, c.dialectPy, c.province, c.provincePy, c.city, c.cityPy, c.county, c.countyPy],
          )).rows[0];
        // 本区县已有的句子（以前批次导过）不重复导入：甲方规定标注文本重复判无效
        const existing = new Set((await q.query<{ t: string }>('select text_dialect as t from sy_sentences where region_id = $1', [region.id])).rows.map((x) => x.t));
        const fresh = c.lines.filter((l) => !existing.has(l.rawTranscript));
        skipped += c.lines.length - fresh.length;
        let seq = (await q.query<{ n: number }>('select coalesce(max(seq), 0) as n from sy_sentences where region_id = $1', [region.id])).rows[0].n;
        const pkgSeqStart = (await q.query<{ n: number }>('select coalesce(max(seq), 0) as n from sy_packages where batch_id = $1 and region_id = $2', [batch.id, region.id])).rows[0].n;
        const chunks = splitPackages(fresh, size);
        for (let i = 0; i < chunks.length; i++) {
          const pkg = (await q.query<{ id: number }>(
            `insert into sy_packages(batch_id, region_id, seq, size) values ($1, $2, $3, $4) returning id`,
            [batch.id, region.id, pkgSeqStart + i + 1, chunks[i].length],
          )).rows[0];
          packages++;
          for (const l of chunks[i]) {
            seq++;
            await q.query(
              `insert into sy_sentences(region_id, seq, text_dialect, text_mandarin, batch_id, package_id, line_no, template, import_batch, ref_duration_sec)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [region.id, seq, l.rawTranscript, l.standardizedText, batch.id, pkg.id, l.lineNo, JSON.stringify(l.template), name, l.refSec ?? null],
            );
            sentences++;
          }
        }
      }
      return { id: batch.id, sentences, packages, skipped };
    });
    if (!result) return res.status(409).json({ error: '这个需求包里的句子以前都导入过了（同一区县重复的句子会跳过），没有新句子可以导入。如果是重复导入，不用再导；如果确实要重录，请先删除原来的批次' });
    dropData(token);
    await audit(ctx.db, req.user!.id, 'batch_import', String(result.id), { name, ...result });
    res.json(result);
  });

  r.get('/', async (_req, res) => {
    await expireOverdue(ctx.db);
    const rows = await ctx.db.query(
      `select b.id, b.name, b.phase, b.status, b.package_size as "packageSize", b.created_at as "createdAt", b.source_name as "sourceName",
              (select count(*) from sy_packages p where p.batch_id = b.id) as "packages",
              (select count(*) from sy_packages p where p.batch_id = b.id and p.status = 'open') as "open",
              (select count(*) from sy_packages p where p.batch_id = b.id and p.status = 'claimed') as "claimed",
              (select count(*) from sy_packages p where p.batch_id = b.id and p.status = 'submitted') as "submitted",
              (select count(*) from sy_packages p where p.batch_id = b.id and p.status = 'approved') as "approved",
              (select count(distinct region_id) from sy_packages p where p.batch_id = b.id) as "regions",
              (select count(*) from sy_sentences s where s.batch_id = b.id) as "sentences",
              (select count(*) from sy_sentences s where s.batch_id = b.id and s.status = 'done') as "recorded",
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c join sy_sentences s on s.id = c.sentence_id
                where s.batch_id = b.id and c.status in ${CURRENT}) as "durationSec",
              (select coalesce(sum(c.voice_sec), 0) from sy_recordings c join sy_sentences s on s.id = c.sentence_id
                where s.batch_id = b.id and c.status in ${CURRENT}) as "voiceSec"
         from sy_batches b order by b.id desc`,
    );
    res.json(rows.rows);
  });

  /** 跨批次的任务包列表（审核队列）：默认列出待审核的，先提交的在前。要注册在 /:id 前面，否则 /packages 会被当成批次 id */
  r.get('/packages', async (req, res) => {
    await expireOverdue(ctx.db);
    const qs = req.query as Record<string, string | undefined>;
    const status = ['open', 'claimed', 'submitted', 'approved'].includes(qs.status ?? '') ? qs.status! : 'submitted';
    const batchId = qs.batchId && /^[0-9]+$/.test(qs.batchId) ? Number(qs.batchId) : null;
    const page = Math.max(1, Number(qs.page) || 1);
    const size = 50;
    const where = `p.status = $1 and ($2 is null or p.batch_id = $2)`;
    const rows = await ctx.db.query(
      `select p.id, p.seq, p.name, p.size, p.status, p.claimed_at as "claimedAt", p.submitted_at as "submittedAt", p.deadline_at as "deadlineAt",
              p.reviewed_at as "reviewedAt", p.returned_count as "returnedCount", b.id as "batchId", b.name as "batchName",
              g.id as "regionId", g.province, g.city, g.county, u.id as "workerId", u.display_name as "workerName", o.name as "orgName",
              (select count(*) from sy_sentences s where s.package_id = p.id and s.status = 'done') as recorded,
              (select count(*) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT} and c.forced) as forced,
              (select coalesce(sum(s.ref_duration_sec), 0) from sy_sentences s where s.package_id = p.id) as "refSec",
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT}) as "durationSec"
         from sy_packages p join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id
         left join sy_users u on u.id = p.claimed_by left join sy_organizations o on o.id = u.org_id
        where ${where} order by ${status === 'approved' ? 'p.reviewed_at desc' : 'p.submitted_at nulls last, p.id'} limit ${size} offset ${(page - 1) * size}`,
      [status, batchId],
    );
    const total = (await ctx.db.query<{ n: number }>(`select count(*) as n from sy_packages p where ${where}`, [status, batchId])).rows[0].n;
    res.json({ items: await withTextStats(ctx.db, rows.rows as Array<{ id: number }>), total, page, size });
  });

  /** 批次详情：每个区县的任务包及进度 */
  r.get('/:id', async (req, res) => {
    // :id 已由 intParams 校验为整数；/packages 列表注册在前面
    const id = Number(req.params.id);
    await expireOverdue(ctx.db);
    const batch = (await ctx.db.query('select id, name, phase, status, package_size as "packageSize", created_at as "createdAt" from sy_batches where id = $1', [id])).rows[0];
    if (!batch) return res.status(404).json({ error: '批次不存在' });
    const pkgs = await ctx.db.query(
      `select p.id, p.seq, p.name, p.published, p.size, p.status, p.claimed_at as "claimedAt", p.submitted_at as "submittedAt",
              p.deadline_at as "deadlineAt", p.reviewed_at as "reviewedAt", p.returned_count as "returnedCount",
              (select count(*) from sy_package_claims pc where pc.package_id = p.id and pc.outcome in ('expired', 'released', 'reclaimed', 'voided')) as "lostClaims",
              g.id as "regionId", g.province, g.city, g.county, g.dialect,
              u.id as "workerId", u.display_name as "workerName", o.name as "orgName",
              (select count(*) from sy_sentences s where s.package_id = p.id and s.status = 'done') as "recorded",
              (select count(*) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT} and c.forced) as "forced",
              (select coalesce(sum(s.ref_duration_sec), 0) from sy_sentences s where s.package_id = p.id) as "refSec",
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT}) as "durationSec"
         from sy_packages p join sy_regions g on g.id = p.region_id
         left join sy_users u on u.id = p.claimed_by left join sy_organizations o on o.id = u.org_id
        where p.batch_id = $1 order by g.province_py, g.city_py, g.county_py, p.seq`,
      [id],
    );
    // 未分包的句子：管理员从任务包里移出来的，等着放进别的包
    const unassigned = await ctx.db.query(
      `select s.id, s.seq, s.region_id as "regionId", s.text_dialect as "textDialect", s.text_mandarin as "textMandarin", g.city, g.province, g.county
         from sy_sentences s join sy_regions g on g.id = s.region_id
        where s.batch_id = $1 and s.package_id is null order by g.province_py, g.city_py, g.county_py, s.seq`,
      [id],
    );
    res.json({ batch, packages: await withTextStats(ctx.db, pkgs.rows as Array<{ id: number }>), unassigned: unassigned.rows });
  });

  // ---------- 任务包编辑：移动句子、新建 / 拆分 / 删除任务包（只能动还没人领的包） ----------
  type Req = import('express').Request;
  type Res = import('express').Response;
  const edit = (action: string, fn: (q: Queryable, req: Req) => Promise<Record<string, unknown>>) => async (req: Req, res: Res) => {
    try {
      const out = await ctx.db.tx((q) => fn(q, req));
      await audit(ctx.db, req.user!.id, action, String(req.params.id ?? req.params.pid), { ...req.body, ...out });
      res.json(out);
    } catch (err) {
      if (err instanceof EditError) return res.status(err.status).json({ error: err.message });
      throw err;
    }
  };
  const idList = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : []);

  /** 移动句子：to = 任务包 id / 'new'（用这些句子新建一个包）/ null（移出到未分包） */
  r.post('/:id/sentences/move', edit('package_move_sentences', async (q, req) => {
    const raw = req.body?.to;
    const to: number | 'new' | null = raw === 'new' ? 'new' : raw === null || raw === undefined || raw === '' ? null : Number(raw);
    if (typeof to === 'number' && !Number.isInteger(to)) throw new EditError('目标任务包不正确', 400);
    return { packageId: await moveSentences(q, Number(req.params.id), idList(req.body?.sentenceIds), to) };
  }));

  /** 拆分任务包：按每包 size 句拆成几个包 */
  /** 整批按新的每包句数重分（只动没人领过的包），body = { size } */
  r.post('/:id/resplit', edit('batch_resplit', async (q, req) => resplitBatch(q, Number(req.params.id), Number(req.body?.size))));
  r.post('/packages/:pid/split', edit('package_split', async (q, req) => ({ created: await splitPackage(q, Number(req.params.pid), Number(req.body?.size)) })));

  /** 删除任务包：句子回到未分包 */
  r.delete('/packages/:pid', edit('package_delete', async (q, req) => {
    await deletePackage(q, Number(req.params.pid));
    return { ok: true };
  }));

  r.patch('/:id', async (req, res) => {
    const id = Number(req.params.id);
    const name = String(req.body?.name ?? '').trim();
    if (!name || name.length > 100) return res.status(400).json({ error: '请填写批次名称' });
    const u = await ctx.db.query('update sy_batches set name = $2 where id = $1', [id, name]);
    if (!u.rowCount) return res.status(404).json({ error: '批次不存在' });
    await audit(ctx.db, req.user!.id, 'batch_rename', String(id), { name });
    res.json({ ok: true });
  });

  /** 删除批次：只有还没有任何录音时才能删（录过的批次请用“结束”） */
  r.delete('/:id', async (req, res) => {
    const id = Number(req.params.id);
    const batch = (await ctx.db.query<{ name: string }>('select name from sy_batches where id = $1', [id])).rows[0];
    if (!batch) return res.status(404).json({ error: '批次不存在' });
    const n = (await ctx.db.query<{ n: number }>(
      'select count(*) as n from sy_recordings c join sy_sentences s on s.id = c.sentence_id where s.batch_id = $1', [id],
    )).rows[0].n;
    if (n) return res.status(409).json({ error: `这个批次已经有 ${n} 条录音，不能删除。不再需要的话可以点“结束”` });
    await ctx.db.tx(async (q) => {
      await q.query('update sy_exports set batch_id = null where batch_id = $1', [id]);
      await q.query('delete from sy_batches where id = $1', [id]); // 任务包、句子、领取记录级联删除
    });
    await audit(ctx.db, req.user!.id, 'batch_delete', String(id), { name: batch.name });
    res.json({ ok: true });
  });

  r.post('/:id/status', async (req, res) => {
    const id = Number(req.params.id);
    const status = req.body?.status;
    if (!['draft', 'published', 'closed'].includes(status)) return res.status(400).json({ error: '状态不正确' });
    const found = await ctx.db.tx(async (q) => {
      const u = await q.query('update sy_batches set status = $2 where id = $1', [id, status]);
      // 整批发布：所有任务包一起发布（只发布部分包用 /:id/packages/publish）
      if (u.rowCount && status === 'published') await q.query('update sy_packages set published = 1 where batch_id = $1', [id]);
      return !!u.rowCount;
    });
    if (!found) return res.status(404).json({ error: '批次不存在' });
    await audit(ctx.db, req.user!.id, 'batch_status', String(id), { status });
    res.json({ ok: true });
  });

  /** 只发布（或取消发布）选中的任务包。发布时批次还没发布就一起发布；已被领取的包不受“取消发布”影响 */
  r.post('/:id/packages/publish', async (req, res) => {
    const id = Number(req.params.id);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    const on = req.body?.published !== false;
    if (!ids.length) return res.status(400).json({ error: '请先勾选任务包' });
    const out = await ctx.db.tx(async (q) => {
      const b = (await q.query<{ status: string }>('select status from sy_batches where id = $1', [id])).rows[0];
      if (!b) return null;
      const u = await q.query(
        `update sy_packages set published = $3 where batch_id = $1 and id in (select value from json_each($2))${on ? '' : " and status = 'open'"}`,
        [id, ids, on ? 1 : 0],
      );
      const batchPublished = on && b.status === 'draft';
      if (batchPublished) await q.query("update sy_batches set status = 'published' where id = $1", [id]);
      return { changed: u.rowCount ?? 0, batchPublished };
    });
    if (!out) return res.status(404).json({ error: '批次不存在' });
    await audit(ctx.db, req.user!.id, on ? 'package_publish' : 'package_unpublish', String(id), { ids, ...out });
    res.json(out);
  });

  /** 任务包改名：空 = 恢复默认的“第 N 包” */
  r.patch('/packages/:pid', async (req, res) => {
    const pid = Number(req.params.pid);
    const name = String(req.body?.name ?? '').trim();
    if (name.length > 50) return res.status(400).json({ error: '名称最多 50 个字' });
    const u = await ctx.db.query('update sy_packages set name = $2 where id = $1', [pid, name || null]);
    if (!u.rowCount) return res.status(404).json({ error: '任务包不存在' });
    await audit(ctx.db, req.user!.id, 'package_rename', String(pid), { name });
    res.json({ ok: true, name: name || null });
  });

  /** 任务包详情：每句的录音状态 */
  r.get('/packages/:pid', async (req, res) => {
    const pid = Number(req.params.pid);
    const pkg = (await ctx.db.query(
      `select p.id, p.seq, p.name, p.published, p.size, p.status, p.batch_id as "batchId", p.region_id as "regionId", g.province, g.city, g.county, u.display_name as "workerName",
              p.claimed_at as "claimedAt", p.deadline_at as "deadlineAt", p.submitted_at as "submittedAt", p.reviewed_at as "reviewedAt",
              p.review_note as "reviewNote", p.returned_count as "returnedCount", r.display_name as "reviewerName"
         from sy_packages p join sy_regions g on g.id = p.region_id left join sy_users u on u.id = p.claimed_by left join sy_users r on r.id = p.reviewed_by
        where p.id = $1`, [pid],
    )).rows[0];
    if (!pkg) return res.status(404).json({ error: '任务包不存在' });
    // 历次领取：超时释放、收回、放弃的录音仍保留，可在“语音明细”里按任务包查看
    const claims = await ctx.db.query(
      `select pc.id, pc.claimed_at as "claimedAt", pc.ended_at as "endedAt", pc.outcome, u.id as "workerId", u.display_name as "workerName",
              (select count(*) from sy_recordings c where c.package_id = pc.package_id and c.recorder_id = pc.user_id
                 and c.created_at >= pc.claimed_at and (pc.ended_at is null or c.created_at <= pc.ended_at)
                 and c.status <> 'machine_failed') as recordings
         from sy_package_claims pc join sy_users u on u.id = pc.user_id where pc.package_id = $1 order by pc.claimed_at`, [pid],
    );
    const items = await ctx.db.query(
      `select s.id, s.seq, s.text_dialect as "textDialect", s.text_mandarin as "textMandarin", s.status, s.ref_duration_sec as "refSec",
              c.id as "recordingId", c.transcript, c.duration_sec as "durationSec", c.voice_sec as "voiceSec", c.forced,
              c.noise_scene as "noiseScene", c.created_at as "recordedAt", c.server_analysis -> 'issues' as issues,
              (select count(*) from sy_recordings x where x.sentence_id = s.id) as attempts
         from sy_sentences s left join sy_recordings c on c.id = s.recording_id
        where s.package_id = $1 order by s.seq`,
      [pid],
    );
    res.json({ package: pkg, items: items.rows, claims: claims.rows });
  });

  /** 录音文件所在目录（推到标注平台时写绝对路径） */
  const filesDir = labelFilesDir(ctx);

  // 审核通过 / 打回 / 作废：与 /api/review 共用 packageLife.ts 里的同一组函数
  const life = (fn: (req: Req) => Promise<unknown>) => async (req: Req, res: Res) => {
    try {
      res.json(await fn(req));
    } catch (err) {
      if (err instanceof LifeError) return res.status(err.status).json({ error: err.message, ...err.extra });
      throw err;
    }
  };

  /** 审核通过（可批量）：包里的录音计入兼职实际时长，并在同一个事务里推成标注平台的待标注任务 */
  r.post('/packages/approve', life((req) => reviewApprove(ctx.db, req.user!.id, req.body?.ids, filesDir, req.body?.force === true)));

  /** 标注平台：批次对应的项目、已推送 / 待推送条数，以及标注端地址 */
  r.get('/:id/label', async (req, res) => {
    const st = await labelStatus(ctx.db, Number(req.params.id));
    res.json({ ...st, url: st.projectId ? `${ctx.config.labelUrl}/vendor/project/${st.projectId}` : null, labelUrl: ctx.config.labelUrl });
  });

  /** 标注平台：补推这个批次所有已审核通过、还没推送的录音（比如平台表是后来才有的） */
  r.post('/:id/label-sync', async (req, res) => {
    const batchId = Number(req.params.id);
    const st = await labelStatus(ctx.db, batchId);
    if (!st.ready) return res.status(409).json({ error: '标注平台的表不在这个数据库里或版本太旧，请先升级并重启标注平台' });
    const pkgs = (await ctx.db.query<{ id: number }>(`select id from sy_packages where batch_id = $1 and status = 'approved' order by id`, [batchId])).rows;
    let created = 0;
    for (const p of pkgs) created += (await ctx.db.tx((q) => syncPackageToLabel(q, p.id, req.user!.id, filesDir)))?.created ?? 0;
    await audit(ctx.db, req.user!.id, 'label_sync', String(batchId), { created });
    res.json({ created, ...(await labelStatus(ctx.db, batchId)) });
  });

  /** 退回修改：回到原兼职手里重新计时，勾选的句子需要重录（待审核、已通过的包都能退回） */
  r.post('/packages/:pid/return', life(async (req) => {
    const out = await reviewReturn(ctx.db, req.user!.id, ctx.config.packageHours, Number(req.params.pid), req.body);
    return { rejected: out.rejected }; // 响应保持原样
  }));

  /** 作废重发：整包录音作废（不计时长），任务包重新开放给别人领 */
  r.post('/packages/:pid/void', life((req) => reviewVoid(ctx.db, req.user!.id, Number(req.params.pid))));

  /**
   * 正字修改记录（反馈甲方）：审核时改过“正确方言文本”的句子，逐句列出剔除了哪些字、哪些字改成了什么。
   * 甲方允许剔除无法识别 / 无法发音的方言字（raw_transcript 不改，只改 transcript），但要把剔除情况反馈给他们。
   * regionIds 可选（逗号分隔），只看部分区县
   */
  /**
   * 内部明细（自己核对、结算用，不交给甲方）：本批次所有有效录音，带兼职、组织、强制提交、机检问题、审核状态等；
   * 第二页是发音人信息。可按区县筛选（regionIds=1,2）。不含音频，不影响交付台账。
   */
  r.get('/:id/internal-detail.xlsx', async (req, res) => {
    const id = Number(req.params.id);
    const batch = (await ctx.db.query<{ name: string }>('select name from sy_batches where id = $1', [id])).rows[0];
    if (!batch) return res.status(404).json({ error: '批次不存在' });
    const regionIds = String(req.query.regionIds ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const { buf, rows } = await internalDetailWorkbook(ctx.db, id, regionIds);
    await audit(ctx.db, req.user!.id, 'internal_detail_export', String(id), { rows, regionIds });
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${batch.name}_内部明细.xlsx`)}`);
    res.send(buf);
  });

  r.get('/:id/text-changes.xlsx', async (req, res) => {
    const id = Number(req.params.id);
    const batch = (await ctx.db.query<{ name: string }>('select name from sy_batches where id = $1', [id])).rows[0];
    if (!batch) return res.status(404).json({ error: '批次不存在' });
    const regionIds = String(req.query.regionIds ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const rows = (await ctx.db.query<{
      province: string; city: string; county: string; pkg: string; line_no: number | null; seq: number; mandarin: string; raw: string; transcript: string;
      editor: string | null; edited_at: string | null;
    }>(
      `select g.province, g.city, g.county, coalesce(p.name, '第' || p.seq || '包') as pkg, s.line_no, s.seq, s.text_mandarin as mandarin,
              s.text_dialect as raw, c.transcript, u.display_name as editor, c.transcript_edited_at as edited_at
         from sy_recordings c join sy_sentences s on s.id = c.sentence_id join sy_packages p on p.id = c.package_id join sy_regions g on g.id = s.region_id
         left join sy_users u on u.id = c.transcript_edited_by
        where s.batch_id = $1 and c.status in ${CURRENT} and c.transcript <> s.text_dialect
          and (json_array_length($2) = 0 or s.region_id in (select value from json_each($2)))
        order by g.province_py, g.city_py, g.county_py, p.seq, s.seq`,
      [id, regionIds],
    )).rows;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('正字修改记录');
    ws.addRow(['省', '市', '区县', '任务包', '句子序号', '普通话', '甲方方言原文（raw_transcript）', '审核后文本（transcript）', '剔除的字', '改字（原→改）', '新增的字', '错误字数', '原文字数', '修改人', '修改时间']);
    const removed = new Map<string, number>();
    for (const r of rows) {
      const d = diffText(r.raw, r.transcript);
      for (const ch of d.deleted) removed.set(ch, (removed.get(ch) ?? 0) + 1);
      ws.addRow([
        r.province, r.city, r.county, r.pkg, r.line_no ?? r.seq, r.mandarin, r.raw, r.transcript,
        d.deleted.join(' '), d.replaced.map(([a, b]) => `${a}→${b}`).join(' '), d.inserted.join(' '), d.errors, d.chars,
        r.editor ?? '', r.edited_at ? new Date(r.edited_at).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '',
      ]);
    }
    ws.columns.forEach((c, i) => (c.width = [8, 10, 10, 10, 8, 24, 28, 28, 12, 16, 10, 8, 8, 10, 18][i] ?? 12));
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    // 汇总：被剔除最多的字，方便甲方核对正字
    const sum = wb.addWorksheet('剔除字汇总');
    sum.addRow(['被剔除的字', '次数']);
    for (const [ch, n] of [...removed].sort((a, b) => b[1] - a[1])) sum.addRow([ch, n]);
    sum.columns.forEach((c) => (c.width = 14));
    await audit(ctx.db, req.user!.id, 'text_changes_export', String(id), { rows: rows.length });
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="text_changes_${id}.xlsx"; filename*=UTF-8''${encodeURIComponent(`${batch.name}_正字修改记录.xlsx`)}`);
    res.end(buf);
  });

  /** 延长期限 */
  r.post('/packages/:pid/extend', async (req, res) => {
    const pid = Number(req.params.pid);
    const hours = Math.min(72, Math.max(0.01, Number(req.body?.hours ?? ctx.config.packageHours) || ctx.config.packageHours));
    const u = await ctx.db.query(
      `update sy_packages set deadline_at = ts_add(max(deadline_at, now()), $2 * 3600) where id = $1 and status = 'claimed' and deadline_at is not null returning deadline_at as "deadlineAt"`,
      [pid, hours],
    );
    if (!u.rows.length && (await ctx.db.query(`select 1 from sy_packages where id = $1 and status = 'claimed' and deadline_at is null`, [pid])).rowCount) {
      return res.status(409).json({ error: '审核退回重录的任务包没有截止时间，不用延期' });
    }
    if (!u.rows.length) return res.status(409).json({ error: '只能给“录制中”的任务包延期' });
    await audit(ctx.db, req.user!.id, 'package_extend', String(pid), { hours });
    res.json(u.rows[0]);
  });

  /** 解析导出选项（交付格式，见 export/batchAudio.ts）；阶段默认取批次的阶段 */
  const loadExportCtx = async (id: number, raw: Record<string, unknown> | undefined) => {
    const batch = (await ctx.db.query<{ name: string; phase: string }>('select name, phase from sy_batches where id = $1', [id])).rows[0];
    if (!batch) return { status: 404, error: '批次不存在' } as const;
    const o = normalizeBatchOptions(raw, batch.phase);
    if ('error' in o) return { status: 400, error: o.error } as const;
    return { batch, o: o.options } as const;
  };

  /** 导出前看看：会导出多少条、各区县多少、目录示例，以及交付格式自检结果 */
  r.get('/:id/export/preview', async (req, res) => {
    const id = Number(req.params.id);
    const c = await loadExportCtx(id, req.query as Record<string, unknown>);
    if ('error' in c) return res.status(c.status ?? 400).json({ error: c.error });
    const plan = await planBatchExport(ctx.db, id, c.o);
    const check = await validateDelivery(plan, ctx.store);
    const issues = { ...plan.issues, badTranscripts: plan.issues.badTranscripts.slice(0, 100), badCount: plan.issues.badTranscripts.length };
    res.json({ ...summarizeBatchPlan(plan), options: c.o, check, issues });
  });

  /**
   * 推送前选范围：每个任务包按当前勾选（只要审核通过 / 只要新增 / 含强制提交）能导出多少条、多少时长，
   * 以及每个任务包已交付（有效导出里）和已上传到甲方 OSS 的时长。前端按区县汇总，勾任务包推送。
   */
  r.get('/:id/export/pushable', async (req, res) => {
    const id = Number(req.params.id);
    const q = req.query as Record<string, string | undefined>;
    const flag = (v: string | undefined, def: boolean) => (v === undefined || v === '' ? def : v === 'true' || v === '1');
    const rows = (await ctx.db.query(
      `with rc as (
         select s.package_id, c.duration_sec, c.voice_sec, c.forced, c.exported_at,
                exists (select 1 from sy_batch_export_items i join sy_exports e on e.id = i.export_id
                         where i.recording_id = c.id and e.status = 'done' and e.oss_status = 'done') as pushed
           from sy_sentences s join sy_recordings c on c.id = s.recording_id and c.status in ('pending_review', 'approved')
          where s.batch_id = $1),
       j as (
         select k.id, k.region_id, k.seq, k.status, rc.package_id, rc.duration_sec, rc.voice_sec, rc.forced, rc.exported_at, rc.pushed,
                ((not $2 or k.status = 'approved') and (not $3 or rc.exported_at is null) and ($4 or not rc.forced)) as ok
           from sy_packages k left join rc on rc.package_id = k.id
          where k.batch_id = $1)
       select id, region_id as "regionId", status,
              count(package_id) as "allAudio", coalesce(sum(duration_sec), 0) as "allSec",
              count(package_id) filter (where exported_at is not null) as "exportedAudio",
              count(package_id) filter (where ok) as audio,
              coalesce(sum(duration_sec) filter (where ok), 0) as "durationSec",
              coalesce(sum(voice_sec) filter (where ok), 0) as "voiceSec",
              count(package_id) filter (where ok and forced) as forced,
              coalesce(sum(duration_sec) filter (where exported_at is not null), 0) as "exportedSec",
              coalesce(sum(duration_sec) filter (where pushed), 0) as "pushedSec",
              coalesce(sum(voice_sec) filter (where pushed), 0) as "pushedVoiceSec"
         from j
        group by id, region_id, seq, status
        order by region_id, seq`,
      [id, flag(q.reviewedOnly, true), flag(q.onlyNew, true), flag(q.includeForced, true)],
    )).rows;
    res.json({ packages: rows });
  });

  // ---------- 甲方退回（按句）：匹配清单 → 退回（录音作废、句子进新任务包）→ 台账 ----------
  r.post('/:id/client-reject/match', async (req, res) => {
    res.json(await matchClientReject(ctx.db, Number(req.params.id), String(req.body?.text ?? '')));
  });
  r.post('/:id/client-reject', async (req, res) => {
    const id = Number(req.params.id);
    try {
      const out = await ctx.db.tx((q) => clientReject(q, id, req.user!.id, req.body?.recordingIds, req.body?.reason));
      await audit(ctx.db, req.user!.id, 'client_reject', String(id), { rejected: out.rejected, packages: out.packages.map((p) => p.id), reason: String(req.body?.reason ?? '').slice(0, 200) });
      res.json(out);
    } catch (err) {
      if (err instanceof RejectError) return res.status(err.status).json({ error: err.message });
      throw err;
    }
  });
  /** 手动选择要退回的录音：不传 packageId 返回区县 → 任务包汇总，传了返回这个包里已交付的录音 */
  r.get('/:id/client-reject/delivered', async (req, res) => {
    const pid = Number(req.query.packageId);
    res.json(await deliveredForPick(ctx.db, Number(req.params.id), Number.isInteger(pid) && pid > 0 ? pid : undefined));
  });
  r.get('/:id/client-rejections', async (req, res) => {
    res.json(await listClientRejections(ctx.db, { batchId: Number(req.params.id) }));
  });

  /** 生成交付包（后台），完成后在“导出记录”里下载 */
  r.post('/:id/export', async (req, res) => {
    const id = Number(req.params.id);
    const c = await loadExportCtx(id, req.body);
    if ('error' in c) return res.status(c.status ?? 400).json({ error: c.error });
    const { batch, o } = c;
    if ((await ctx.db.query(`select 1 from sy_exports where status = 'running'`)).rowCount) return res.status(409).json({ error: '已有导出任务在进行，请等它完成' });
    const seenId = await lastExportId(ctx.db);
    const plan = await planBatchExport(ctx.db, id, o);
    if (!plan.items.length) return res.status(400).json({ error: o.onlyNew ? '没有可导出的新语音（上次导出之后）' : o.reviewedOnly ? '这个批次还没有审核通过的任务包' : '这个批次还没有录音' });
    // 交付格式自检：有错误不导出
    const check = await validateDelivery(plan, ctx.store);
    if (!check.ok) return res.status(400).json({ error: `交付格式自检未通过（${check.errors.length} 项），请先处理`, errors: check.errors, warnings: check.warnings });
    // 记下涉及的区县：按任务包选的，取这些任务包所在的区县
    const regionIds = o.packageIds.length
      ? (await ctx.db.query<{ region_id: number }>('select distinct region_id from sy_packages where id in (select value from json_each($1))', [o.packageIds])).rows.map((x) => x.region_id).filter((x) => !o.regionIds.length || o.regionIds.includes(x))
      : o.regionIds.length ? o.regionIds : (await ctx.db.query<{ region_id: number }>('select distinct region_id from sy_packages where batch_id = $1', [id])).rows.map((x) => x.region_id);
    // 登记在写事务里重新核对“没有在跑的导出”，sample 号不会重复分配，见 export/register.ts
    const reg = await registerExport(ctx.db, seenId, async (q) => {
      const row = (await q.query<{ id: number }>(
        `insert into sy_exports(status, kind, batch_id, options, region_ids, created_by, audio_count, voice_sec, report)
         values ('running', 'batch', $1, $2, $3, $4, $5, $6, $7) returning id`,
        [id, JSON.stringify({ ...o, batchName: batch.name }), regionIds, req.user!.id, plan.totals.audio, plan.totals.voiceSec,
          JSON.stringify({ root: plan.root, totals: plan.totals, counties: plan.counties })],
      )).rows[0];
      for (const it of plan.items) if (it.newSampleNo) await q.query('update sy_recordings set sample_no = $2 where id = $1', [it.recordingId, it.sampleNo]);
      return row.id;
    });
    if ('busy' in reg) return res.status(409).json({ error: reg.busy });
    const exportId = reg.ok;
    await audit(ctx.db, req.user!.id, 'batch_export', String(exportId), { batch: id, audio: plan.totals.audio, ...o });
    // 后台打包。最外层兜住所有错误：后台任务出错不能让进程退出
    void (async () => {
      let last = 0;
      try {
        const file = path.join(ctx.config.dataDir, 'exports', `${exportId}.zip`);
        const { bytes } = await buildZip(plan, ctx.store, file, { speakerSheet: o.speakerSheet }, (ratio) => {
          if (Date.now() - last < 1000) return;
          last = Date.now();
          void ctx.db.query('update sy_exports set progress = $2 where id = $1', [exportId, ratio]).catch(() => {});
        });
        await ctx.db.tx(async (q) => {
          await q.query(`update sy_exports set status = 'done', progress = 1, bytes = $2, file_key = $3, finished_at = now() where id = $1`, [exportId, bytes, `${exportId}.zip`]);
          await q.query('update sy_recordings set exported_at = now() where id in (select value from json_each($1))', [plan.recordingIds]);
          await q.query(
            'insert into sy_batch_export_items(export_id, recording_id) select $1, value from json_each($2) where true on conflict do nothing',
            [exportId, plan.recordingIds],
          );
        });
      } catch (err) {
        console.error('[batch export] failed', err);
        await ctx.db.query(`update sy_exports set status = 'failed', error = $2, finished_at = now() where id = $1`, [exportId, String((err as Error).message).slice(0, 500)]);
      }
    })().catch((err) => console.error('[batch export] 后台任务异常', err));
    res.json({ id: exportId });
  });

  /** 收回任务包：重新开放给别人领。已录的录音保留在后台（标为已释放，不计时长、不导出） */
  r.post('/packages/:pid/reclaim', async (req, res) => {
    const pid = Number(req.params.pid);
    if (!(await ctx.db.tx((q) => reopenPackage(q, pid, 'reclaimed', ['claimed'])))) return res.status(409).json({ error: '只能收回“录制中”的任务包' });
    await audit(ctx.db, req.user!.id, 'package_reclaim', String(pid));
    res.json({ ok: true });
  });

  return r;
}
