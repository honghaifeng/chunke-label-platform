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
              e.kind, e.batch_id as "batchId", b.name as "batchName"
         from sy_exports e join sy_users u on u.id = e.created_by left join sy_batches b on b.id = e.batch_id
        where ($1 is null or e.kind = $1) order by e.id desc limit 100`,
      [typeof _req.query.kind === 'string' ? _req.query.kind : null],
    );
    res.json(rows.rows);
  });

  r.get('/:id', async (req, res) => {
    const row = (await ctx.db.query('select id, status, options, report, progress, error from sy_exports where id = $1', [Number(req.params.id)])).rows[0];
    if (!row) return res.status(404).json({ error: '导出任务不存在' });
    res.json(row);
  });

  r.get('/:id/download', async (req, res) => {
    const id = Number(req.params.id);
    const row = (await ctx.db.query<{ status: string; kind: string; options: ExportOptions & { batchName?: string } }>('select status, kind, options from sy_exports where id = $1', [id])).rows[0];
    if (!row || row.status !== 'done') return res.status(404).json({ error: '交付包不存在或还没生成好' });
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
  r.post('/:id/void', async (req, res) => {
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
    await audit(ctx.db, req.user!.id, 'export_void', String(id), { reason: String(req.body?.reason ?? '').slice(0, 200), restored });
    res.json({ ok: true, restored });
  });

  return r;
}

/** 服务重启时，上次没跑完的任务标记为失败并回滚台账；顺手删掉打包到一半留下的 .zip.part */
export async function recoverExports(ctx: AppCtx) {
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
