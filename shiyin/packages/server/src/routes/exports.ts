/**
 * 交付导出：预览（自检 + 统计）→ 生成交付包（后台）→ 下载 → 登记交付台账。
 * 一次只跑一个导出任务。作废一个包会把它的录音从交付台账移除，下次可以重新导出（文件名不变）。
 */
import { createReadStream } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { buildZip } from '../export/build';
import { purgeExportFile } from '../export/cleanup';
import { beginVoid, endVoid, ossPreflight, recoverOssUploads, startOssUpload } from '../export/ossUpload';
import { ossConfigured } from '../oss';
import { defaultExportOptions, normalizeOptions, type ExportOptions } from '../export/options';
import { planExport, type ExportPlan } from '../export/plan';
import { lastExportId, registerExport } from '../export/register';
import { intParams } from '../params';

function summarize(plan: ExportPlan) {
  return {
    root: plan.root,
    totals: plan.totals,
    counties: plan.counties,
    excluded: plan.excluded,
    files: plan.texts.map((t) => t.path).sort(),
    sampleWav: plan.items.slice(0, 3).map((i) => i.path),
    sampleMetadata: plan.sampleMetadata,
  };
}

export function exportsRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('admin'));
  intParams(r, 'id');
  const exportFile = (id: number) => path.join(ctx.config.dataDir, 'exports', `${id}.zip`);

  async function parse(body: { regionIds?: unknown; options?: Partial<ExportOptions> }) {
    const regionIds = Array.isArray(body?.regionIds) ? [...new Set(body.regionIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
    if (!regionIds.length) return { error: '请至少选择一个区县' };
    const o = normalizeOptions(body?.options);
    if ('error' in o) return { error: o.error };
    return { regionIds, options: o.options };
  }

  r.get('/defaults', (_req, res) => res.json(defaultExportOptions()));

  /** 甲方 OSS 上传是否可用、传到哪（页面上显示目标目录、供应商默认值） */
  r.get('/oss-config', (_req, res) => {
    const c = ctx.config.oss;
    res.json({ enabled: ossConfigured(c), bucket: c.bucket, prefix: c.prefix, supplier: c.supplier });
  });

  /** 上传前预检：要传什么、传到哪、OSS 目标目录里已有什么（确认弹窗用） */
  r.get('/:id/oss-preflight', async (req, res) => {
    const p = await ossPreflight(ctx, Number(req.params.id));
    if ('error' in p) return res.status(p.status).json({ error: p.error });
    res.json(p);
  });

  /** 把交付包逐个文件上传到甲方 OSS（后台进行，页面轮询列表看进度）；失败后再点就是继续上传，已传的跳过 */
  r.post('/:id/oss-upload', async (req, res) => {
    const id = Number(req.params.id);
    const r0 = await startOssUpload(ctx, id, req.user!.id, { word: req.body?.confirm, files: req.body?.files });
    if ('error' in r0) return res.status(r0.status).json({ error: r0.error });
    await audit(ctx.db, req.user!.id, 'export_oss_upload', String(id), { dir: `oss://${ctx.config.oss.bucket}/${r0.prefix}` });
    res.json({ ok: true, dir: `oss://${ctx.config.oss.bucket}/${r0.prefix}` });
  });

  r.post('/preview', async (req, res) => {
    const p = await parse(req.body);
    if ('error' in p) return res.status(400).json({ error: p.error });
    const plan = await planExport(ctx.db, ctx.store, p.regionIds, p.options);
    res.json(summarize(plan));
  });

  r.post('/', async (req, res) => {
    const p = await parse(req.body);
    if ('error' in p) return res.status(400).json({ error: p.error });
    const running = (await ctx.db.query('select 1 from sy_exports where status = $1', ['running'])).rowCount;
    if (running) return res.status(409).json({ error: '已有导出任务在进行，请等它完成' });

    const seenId = await lastExportId(ctx.db);
    const plan = await planExport(ctx.db, ctx.store, p.regionIds, p.options);
    if (!plan.items.length) return res.status(400).json({ error: '没有可导出的录音（已交付的不会重复导出）' });

    // 先登记：分配 sample 号、写交付台账。之后打包失败则回滚台账（sample 号保留，文件名稳定）
    // 登记在写事务里重新核对“没有在跑的导出”，见 export/register.ts
    const reg = await registerExport(ctx.db, seenId, async (q) => {
      const row = (await q.query<{ id: number }>(
        `insert into sy_exports(status, options, region_ids, created_by, audio_count, voice_sec, report) values ('running', $1, $2, $3, $4, $5, $6) returning id`,
        [JSON.stringify(p.options), p.regionIds, req.user!.id, plan.totals.audio, plan.totals.voiceSec, JSON.stringify(summarize(plan))],
      )).rows[0];
      for (const it of plan.items) {
        if (it.newSampleNo) await q.query('update sy_recordings set sample_no = $2 where id = $1', [it.recordingId, it.sampleNo]);
        await q.query('insert into sy_export_items(export_id, recording_id, path) values ($1, $2, $3)', [row.id, it.recordingId, it.path]);
      }
      return row.id;
    });
    if ('busy' in reg) return res.status(409).json({ error: reg.busy });
    const id = reg.ok;
    await audit(ctx.db, req.user!.id, 'export_start', String(id), { regions: p.regionIds, audio: plan.totals.audio });

    // 后台打包，页面轮询进度。最外层兜住所有错误：后台任务出错不能让进程退出
    void (async () => {
      let lastWrite = 0;
      try {
        const { bytes } = await buildZip(plan, ctx.store, exportFile(id), { speakerSheet: p.options.speakerSheet }, (ratio) => {
          if (Date.now() - lastWrite < 1000) return;
          lastWrite = Date.now();
          void ctx.db.query('update sy_exports set progress = $2 where id = $1', [id, ratio]).catch(() => {});
        });
        await ctx.db.query(`update sy_exports set status = 'done', progress = 1, bytes = $2, file_key = $3, finished_at = now() where id = $1`, [id, bytes, `${id}.zip`]);
      } catch (err) {
        console.error('[export] failed', err);
        await ctx.db.tx(async (q) => {
          await q.query('delete from sy_export_items where export_id = $1', [id]);
          await q.query(`update sy_exports set status = 'failed', error = $2, finished_at = now() where id = $1`, [id, String((err as Error).message).slice(0, 500)]);
        });
      }
    })().catch((err) => console.error('[export] 后台任务异常', err));
    res.json({ id });
  });

  r.get('/', async (_req, res) => {
    const rows = await ctx.db.query(
      `select e.id, e.status, e.options, e.region_ids as "regionIds", e.created_at as "createdAt", e.finished_at as "finishedAt",
              e.audio_count as "audioCount", e.voice_sec as "voiceSec", e.bytes, e.progress, e.error, u.display_name as "createdBy",
              e.kind, e.batch_id as "batchId", b.name as "batchName", e.purged_at as "purgedAt",
              e.oss_status as "ossStatus", e.oss_total as "ossTotal", e.oss_done as "ossDone", e.oss_bytes as "ossBytes", e.oss_prefix as "ossPrefix",
              e.oss_error as "ossError", e.oss_started_at as "ossStartedAt", e.oss_finished_at as "ossFinishedAt", ou.display_name as "ossBy",
              case when e.status = 'done' and e.purged_at is null then ts_add(e.finished_at, $2 * 86400) end as "expiresAt"
         from sy_exports e join sy_users u on u.id = e.created_by left join sy_batches b on b.id = e.batch_id left join sy_users ou on ou.id = e.oss_by
        where ($1 is null or e.kind = $1) order by e.id desc limit 100`,
      [typeof _req.query.kind === 'string' ? _req.query.kind : null, ctx.config.exportKeepDays],
    );
    res.json(rows.rows);
  });

  /**
   * 交付日报（甲方口径）：当日可交付量级 = 当日实际交付数据的标注段总时长（metadata 里所有 segment 的 duration 之和），
   * 不用文件时长。按导出完成时间（北京时间）分日汇总；作废、失败的导出不算；当天没有导出就没有这一天（不写 0 以外的数）。
   * from / to：YYYY-MM-DD（含两端），默认最近 30 天
   */
  r.get('/daily', async (req, res) => {
    const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : null);
    if ((req.query.from && !day(req.query.from)) || (req.query.to && !day(req.query.to))) return res.status(400).json({ error: '日期格式应为 2026-12-01' });
    const to = day(req.query.to) ?? new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const from = day(req.query.from) ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86400_000).toISOString().slice(0, 10);
    if (from > to) return res.status(400).json({ error: '开始日期不能晚于结束日期' });
    const rows = (await ctx.db.query<{
      id: number; finished_at: string; options: { dsDate?: string; phase?: string }; report: { totals?: { segmentSec?: number; durationSec?: number; audio?: number }; counties?: Array<{ name: string; length?: number; audio?: number }> } | null;
      audio_count: number; batch_name: string | null;
    }>(
      `select e.id, e.finished_at, e.options, e.report, e.audio_count, b.name as batch_name
         from sy_exports e left join sy_batches b on b.id = e.batch_id
        where e.status = 'done' and e.finished_at >= $1 and e.finished_at < $2
        order by e.finished_at`,
      [new Date(`${from}T00:00:00+08:00`), new Date(Date.parse(`${to}T00:00:00+08:00`) + 86400_000)],
    )).rows;
    type Day = { date: string; exports: number; audio: number; segmentSec: number; counties: string[]; batches: string[]; dsDates: string[]; ids: number[] };
    const days = new Map<string, Day>();
    for (const r of rows) {
      const date = new Date(new Date(r.finished_at).getTime() + 8 * 3600_000).toISOString().slice(0, 10);
      const d = days.get(date) ?? { date, exports: 0, audio: 0, segmentSec: 0, counties: [], batches: [], dsDates: [], ids: [] };
      const t = r.report?.totals ?? {};
      d.exports++;
      d.ids.push(r.id);
      d.audio += Number(r.audio_count) || 0;
      // 老的导出记录没有 segmentSec：按各区县 dataset_info 的 length（同样是 segment duration 之和）补
      d.segmentSec += Number(t.segmentSec ?? (r.report?.counties ?? []).reduce((s, c) => s + (Number(c.length) || 0), 0)) || 0;
      for (const c of r.report?.counties ?? []) if (!d.counties.includes(c.name)) d.counties.push(c.name);
      if (r.batch_name && !d.batches.includes(r.batch_name)) d.batches.push(r.batch_name);
      if (r.options?.dsDate && !d.dsDates.includes(`ds_${r.options.dsDate}`)) d.dsDates.push(`ds_${r.options.dsDate}`);
      days.set(date, d);
    }
    const list = [...days.values()].map((d) => ({ ...d, segmentSec: Math.round(d.segmentSec * 1000) / 1000 })).sort((a, b) => b.date.localeCompare(a.date));
    res.json({ from, to, days: list, totalSec: Math.round(list.reduce((s, d) => s + d.segmentSec, 0) * 1000) / 1000 });
  });

  r.get('/:id', async (req, res) => {
    const row = (await ctx.db.query('select id, status, options, report, progress, error from sy_exports where id = $1', [Number(req.params.id)])).rows[0];
    if (!row) return res.status(404).json({ error: '导出任务不存在' });
    res.json(row);
  });

  r.get('/:id/download', async (req, res) => {
    const id = Number(req.params.id);
    const row = (await ctx.db.query<{ status: string; kind: string; options: ExportOptions & { batchName?: string }; purged_at: string | null }>('select status, kind, options, purged_at from sy_exports where id = $1', [id])).rows[0];
    if (!row || row.status !== 'done') return res.status(404).json({ error: '交付包不存在或还没生成好' });
    if (row.purged_at) return res.status(410).json({ error: `交付包已超过保留期（${ctx.config.exportKeepDays} 天）被自动清理，需要时请在批次详情里重新导出（不勾“只导出新增”）` });
    const file = exportFile(id);
    let size = 0;
    try {
      size = (await stat(file)).size;
    } catch {
      return res.status(404).json({ error: '交付包文件丢失' });
    }
    const name = row.kind === 'batch'
      ? `${row.options.batchName ?? 'batch'}_语音包_${id}.zip`
      : `source_${row.options.supplier}_${row.options.phase}_ds_${row.options.dsDate}_${id}.zip`;
    await audit(ctx.db, req.user!.id, 'export_download', String(id));
    res.setHeader('content-type', 'application/zip');
    res.setHeader('content-length', String(size));
    res.setHeader('content-disposition', `attachment; filename="export_${id}.zip"; filename*=UTF-8''${encodeURIComponent(name)}`);
    createReadStream(file).pipe(res);
  });

  /** 作废：录音退回“未交付”，下次可以重新导出（sample 号不变，文件名不变） */
  r.post('/:id/void', (req, res, next) => {
    // 同步占住（在任何 await 之前）：作废过程中不能开始上传；正在上传的不能作废。响应结束后放开
    const id = Number(req.params.id);
    if (!beginVoid(id)) return res.status(409).json({ error: '这个包正在上传到甲方 OSS，等上传结束再作废' });
    res.on('close', () => endVoid(id));
    next();
  }, async (req, res) => {
    const id = Number(req.params.id);
    const row = (await ctx.db.query<{ status: string }>('select status from sy_exports where id = $1', [id])).rows[0];
    if (!row) return res.status(404).json({ error: '导出任务不存在' });
    if (row.status === 'running') return res.status(409).json({ error: '任务还在进行，不能作废' });
    if (row.status === 'voided') return res.json({ ok: true });
    let restored = 0;
    await ctx.db.tx(async (q) => {
      await q.query('delete from sy_export_items where export_id = $1', [id]);
      await q.query(`update sy_exports set status = 'voided' where id = $1`, [id]);
      // 按批次导出：这次导出里的录音，“已导出”时间退回到它仍在的其它有效导出里最近的一次；没有别的有效导出就清空（下次“只导出新增”会重新带上）
      const r = await q.query<{ exported_at: Date | null }>(
        `update sy_recordings as c set exported_at = (
            select max(e.finished_at) from sy_batch_export_items i join sy_exports e on e.id = i.export_id
             where i.recording_id = c.id and e.status = 'done' and e.id <> $1)
          where c.id in (select recording_id from sy_batch_export_items where export_id = $1)
          returning exported_at`,
        [id],
      );
      restored = r.rows.filter((x) => !x.exported_at).length;
      await q.query('delete from sy_batch_export_items where export_id = $1', [id]);
    });
    // 作废的包不能再下载：zip 立即删掉，腾出磁盘
    await purgeExportFile(ctx.db, ctx.config.dataDir, id).catch((err) => console.error('[export] 删除作废的导出文件失败', id, err));
    await audit(ctx.db, req.user!.id, 'export_void', String(id), { reason: String(req.body?.reason ?? '').slice(0, 200), restored });
    res.json({ ok: true, restored });
  });

  return r;
}

/** 服务重启时，上次没跑完的任务标记为失败并回滚台账；顺手删掉打包到一半留下的 .zip.part */
export async function recoverExports(ctx: AppCtx) {
  await recoverOssUploads(ctx);
  const stale = (await ctx.db.query<{ id: number }>(`select id from sy_exports where status = 'running'`)).rows;
  for (const { id } of stale) {
    await ctx.db.tx(async (q) => {
      await q.query('delete from sy_export_items where export_id = $1', [id]);
      await q.query(`update sy_exports set status = 'failed', error = '服务重启，任务中断，请重新导出', finished_at = now() where id = $1`, [id]);
    });
  }
  const dir = path.join(ctx.config.dataDir, 'exports');
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (name.endsWith('.zip.part')) await rm(path.join(dir, name), { force: true }).catch((err) => console.error('[export] 清理残留文件失败', name, err));
  }
}
