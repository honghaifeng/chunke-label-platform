/**
 * 需求批次（管理员）：导入甲方需求包 → 按区县每 N 句切任务包 → 发布给对应区县的兼职抢单 → 查看各包、各句的录音状态。
 */
import { Router } from 'express';
import multer from 'multer';
import type { AppCtx } from '../app';
import type { Queryable } from '../db';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { expandUploads, PackageError, parseAliPackage, splitPackages, type PackagePlan } from '../import/aliPackage';
import { dropData, stageData, takeData } from '../import/staging';
import { buildZip } from '../export/build';
import { planBatchExport, type BatchExportOptions } from '../export/batchAudio';
import path from 'node:path';
import { approvePackage, expireOverdue, reopenPackage, returnPackage } from '../packageLife';
import { labelStatus, syncPackageToLabel } from '../labelBridge';
import { deletePackage, EditError, moveSentences, splitPackage } from '../packageEdit';
import { LocalStore } from '../storage';
import { loadRegions, matchRegions } from '../regionMatch';
import { intParams } from '../params';
import { lastExportId, registerExport } from '../export/register';

const upload = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: 50 * 1024 * 1024, files: 5000, fieldSize: 2 * 1024 * 1024 },
});

/** 当前有效录音：机检通过、强制提交的都算；被重录替换的、机检不过没强制提交的不算 */
export const CURRENT = `('pending_review', 'approved')`;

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
    const phase = req.body?.phase === '正式' ? '正式' : '试录';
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
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c where c.package_id = p.id and c.status in ${CURRENT}) as "durationSec"
         from sy_packages p join sy_batches b on b.id = p.batch_id join sy_regions g on g.id = p.region_id
         left join sy_users u on u.id = p.claimed_by left join sy_organizations o on o.id = u.org_id
        where ${where} order by ${status === 'approved' ? 'p.reviewed_at desc' : 'p.submitted_at nulls last, p.id'} limit ${size} offset ${(page - 1) * size}`,
      [status, batchId],
    );
    const total = (await ctx.db.query<{ n: number }>(`select count(*) as n from sy_packages p where ${where}`, [status, batchId])).rows[0].n;
    res.json({ items: rows.rows, total, page, size });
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
    res.json({ batch, packages: pkgs.rows, unassigned: unassigned.rows });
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
  const filesDir = ctx.store instanceof LocalStore ? ctx.store.root : path.join(ctx.config.dataDir, 'files');

  /** 审核通过（可批量）：包里的录音计入兼职实际时长，并在同一个事务里推成标注平台的待标注任务 */
  r.post('/packages/approve', async (req, res) => {
    const ids: number[] = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) return res.status(400).json({ error: '请选择任务包' });
    let n = 0;
    let labelTasks = 0;
    for (const id of ids) {
      const ok = await ctx.db.tx(async (q) => {
        if (!(await approvePackage(q, id, req.user!.id))) return false;
        labelTasks += (await syncPackageToLabel(q, id, req.user!.id, filesDir))?.created ?? 0;
        return true;
      });
      if (ok) n++;
    }
    if (!n) return res.status(409).json({ error: '只能审核“待审核”的任务包' });
    await audit(ctx.db, req.user!.id, 'package_approve', ids.join(','), { approved: n, labelTasks });
    res.json({ approved: n, labelTasks });
  });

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

  /** 退回修改：回到原兼职手里重新计时，勾选的句子需要重录 */
  r.post('/packages/:pid/return', async (req, res) => {
    const pid = Number(req.params.pid);
    const note = String(req.body?.note ?? '').trim().slice(0, 500);
    const sentenceIds: number[] = Array.isArray(req.body?.sentenceIds) ? req.body.sentenceIds.map(Number).filter(Number.isInteger) : [];
    if (!note && !sentenceIds.length) return res.status(400).json({ error: '请勾选要重录的句子，或写明退回原因' });
    const n = await ctx.db.tx((q) => returnPackage(q, pid, req.user!.id, ctx.config.packageHours, sentenceIds, note));
    if (n === null) return res.status(409).json({ error: '只能退回“待审核”的任务包' });
    await audit(ctx.db, req.user!.id, 'package_return', String(pid), { sentences: sentenceIds.length, note });
    res.json({ rejected: n });
  });

  /** 作废重发：整包录音作废（不计时长），任务包重新开放给别人领 */
  r.post('/packages/:pid/void', async (req, res) => {
    const pid = Number(req.params.pid);
    if (!(await ctx.db.tx((q) => reopenPackage(q, pid, 'voided', ['submitted'])))) return res.status(409).json({ error: '只能作废“待审核”的任务包' });
    await audit(ctx.db, req.user!.id, 'package_void', String(pid));
    res.json({ ok: true });
  });

  /** 延长期限 */
  r.post('/packages/:pid/extend', async (req, res) => {
    const pid = Number(req.params.pid);
    const hours = Math.min(72, Math.max(0.01, Number(req.body?.hours ?? ctx.config.packageHours) || ctx.config.packageHours));
    const u = await ctx.db.query(
      `update sy_packages set deadline_at = ts_add(max(deadline_at, now()), $2 * 3600) where id = $1 and status = 'claimed' returning deadline_at as "deadlineAt"`,
      [pid, hours],
    );
    if (!u.rows.length) return res.status(409).json({ error: '只能给“录制中”的任务包延期' });
    await audit(ctx.db, req.user!.id, 'package_extend', String(pid), { hours });
    res.json(u.rows[0]);
  });

  const exportOpts = (b: Record<string, unknown> | undefined): BatchExportOptions => ({
    onlyNew: b?.onlyNew !== false && b?.onlyNew !== 'false',
    reviewedOnly: b?.reviewedOnly !== false && b?.reviewedOnly !== 'false',
    includeForced: b?.includeForced !== false && b?.includeForced !== 'false',
    noisyLabel: String(b?.noisyLabel ?? '有噪音').trim().slice(0, 20) || '有噪音',
    timing: b?.timing === 'file' ? 'file' : 'voice',
  });

  /** 导出前看看：会导出多少条、各区县多少、强制提交多少 */
  r.get('/:id/export/preview', async (req, res) => {
    const id = Number(req.params.id);
    const batch = (await ctx.db.query<{ name: string }>('select name from sy_batches where id = $1', [id])).rows[0];
    if (!batch) return res.status(404).json({ error: '批次不存在' });
    const plan = await planBatchExport(ctx.db, id, batch.name, exportOpts(req.query as Record<string, unknown>));
    res.json({ root: plan.root, totals: plan.totals, counties: plan.counties, files: plan.texts.map((t) => t.path) });
  });

  /** 生成语音包（后台），完成后在“导出记录”里下载 */
  r.post('/:id/export', async (req, res) => {
    const id = Number(req.params.id);
    const batch = (await ctx.db.query<{ name: string }>('select name from sy_batches where id = $1', [id])).rows[0];
    if (!batch) return res.status(404).json({ error: '批次不存在' });
    if ((await ctx.db.query(`select 1 from sy_exports where status = 'running'`)).rowCount) return res.status(409).json({ error: '已有导出任务在进行，请等它完成' });
    const o = exportOpts(req.body);
    const seenId = await lastExportId(ctx.db);
    const plan = await planBatchExport(ctx.db, id, batch.name, o);
    if (!plan.items.length) return res.status(400).json({ error: o.onlyNew ? '没有可导出的新语音（上次导出之后）' : o.reviewedOnly ? '这个批次还没有审核通过的任务包' : '这个批次还没有录音' });
    const regionIds = (await ctx.db.query<{ region_id: number }>('select distinct region_id from sy_packages where batch_id = $1', [id])).rows.map((x) => x.region_id);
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
        const { bytes } = await buildZip(plan, ctx.store, file, { speakerSheet: false }, (ratio) => {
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
