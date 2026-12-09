/**
 * 交付包上传到甲方 OSS：把生成好的 zip 逐个文件（不解压到磁盘）传到
 *   oss://{bucket}/{prefix}source_{供应商}/{阶段}/ds_{日期}/...
 * - 甲方要求原始文件，不收压缩包；
 * - 已经在 OSS 上、大小一致的文件跳过，所以失败后“继续上传”只补没传完的；
 * - 每个文件失败重试 3 次；权限 / 密钥错误直接停；
 * - 同一时间只跑一个上传任务（单进程，内存里记着）。
 */
import { stat } from 'node:fs/promises';
import type { AppCtx } from '../app';
import { logLine } from '../log';
import { contentTypeOf, ossConfigured, ossHeadSize, ossPut, OssError } from '../oss';
import { exportZipPath } from './cleanup';
import { listZip, openZipEntry, type ZipEntry } from './zipRead';

const CONCURRENCY = 6;
const RETRIES = 3;
let running: number | null = null;

export const ossUploadRunning = () => running;

/** 测试里把重试等待调短 */
export const ossUploadTiming = { retryBaseMs: 2000 };

export interface OssExportRow {
  status: string;
  options: { supplier?: string; phase?: string; dsDate?: string };
  purged_at: Date | null;
  oss_status: string | null;
}

/** 这个导出上传到哪个目录（展示用；真正的路径是 prefix + zip 里的文件名） */
export function ossTargetDir(ctx: AppCtx, o: OssExportRow['options']): string {
  return `${ctx.config.oss.prefix}source_${o.supplier}/${o.phase}/ds_${o.dsDate}/`;
}

/** 检查能否上传；能就在后台开始，返回 null，否则返回错误 */
export async function startOssUpload(ctx: AppCtx, id: number, userId: number): Promise<{ status: number; error: string } | { prefix: string }> {
  const c = ctx.config.oss;
  if (!ossConfigured(c)) return { status: 400, error: '服务器没有配置 OSS 上传密钥，请联系技术配置后再上传' };
  const row = (await ctx.db.query<OssExportRow>('select status, options, purged_at, oss_status from sy_exports where id = $1', [id])).rows[0];
  if (!row) return { status: 404, error: '导出任务不存在' };
  if (row.status !== 'done') return { status: 409, error: '交付包还没生成好（或已作废），不能上传' };
  if (row.purged_at) return { status: 410, error: '交付包文件已超过保留期被清理，请重新生成交付包后再上传' };
  if (running !== null || row.oss_status === 'running') return { status: 409, error: running === id ? '这个包正在上传' : '已有交付包在上传，请等它完成' };
  if (c.supplier && row.options.supplier !== c.supplier) {
    return { status: 400, error: `这个交付包的供应商目录是 source_${row.options.supplier}，甲方给我们的目录是 source_${c.supplier}。请把供应商改成 ${c.supplier} 重新生成交付包再上传` };
  }
  const file = exportZipPath(ctx.config.dataDir, id);
  try {
    await stat(file);
  } catch {
    return { status: 404, error: '交付包文件丢失，请重新生成' };
  }
  let entries: ZipEntry[];
  try {
    entries = await listZip(file);
  } catch (err) {
    return { status: 500, error: `交付包读不出来：${(err as Error).message}` };
  }
  const top = `source_${row.options.supplier}/`;
  const bad = entries.find((e) => !e.name.startsWith(top) || e.name.includes('..') || e.name.startsWith('/'));
  if (bad) return { status: 400, error: `交付包里有不在 ${top} 下的文件（${bad.name}），不能上传` };
  if (!entries.length) return { status: 400, error: '交付包是空的' };

  const prefix = ossTargetDir(ctx, row.options);
  running = id;
  await ctx.db.query(
    `update sy_exports set oss_status = 'running', oss_total = $2, oss_done = 0, oss_bytes = 0, oss_prefix = $3, oss_error = null, oss_by = $4,
            oss_started_at = now(), oss_finished_at = null where id = $1`,
    [id, entries.length, prefix, userId],
  );
  logLine('info', 'oss', { event: 'start', export: id, files: entries.length, bytes: entries.reduce((s, e) => s + e.size, 0), dir: prefix });
  void runUpload(ctx, id, file, entries)
    .catch((err) => console.error('[oss] 上传任务异常', id, err))
    .finally(() => { running = null; });
  return { prefix };
}

async function runUpload(ctx: AppCtx, id: number, file: string, entries: ZipEntry[]) {
  const c = ctx.config.oss;
  const started = Date.now();
  let done = 0;
  let skipped = 0;
  let bytes = 0;
  let fatal: Error | null = null;
  const failed: string[] = [];
  let lastWrite = 0;
  const flush = async (force = false) => {
    if (!force && Date.now() - lastWrite < 2000) return;
    lastWrite = Date.now();
    await ctx.db.query('update sy_exports set oss_done = $2, oss_bytes = $3 where id = $1', [id, done, bytes]).catch(() => {});
  };

  async function one(e: ZipEntry) {
    const key = c.prefix + e.name;
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      if (fatal) return;
      if (attempt) await new Promise((r) => setTimeout(r, ossUploadTiming.retryBaseMs * attempt));
      try {
        // 已经在 OSS 上且大小一致：跳过（继续上传、或上次 PUT 其实成功了只是没收到回应）
        const have = await ossHeadSize(c, key);
        if (have === e.size) {
          if (attempt === 0) skipped++;
          done++;
          bytes += e.size;
          return;
        }
        await ossPut(c, key, await openZipEntry(file, e), e.size, contentTypeOf(e.name));
        done++;
        bytes += e.size;
        return;
      } catch (err) {
        lastErr = err as Error;
        // 权限、密钥、bucket 不对：重试没用，整个任务停下
        if (err instanceof OssError && (err.status === 403 || err.status === 401 || err.code === 'NoSuchBucket' || err.code === 'InvalidAccessKeyId' || err.code === 'SignatureDoesNotMatch')) {
          fatal = err;
          return;
        }
      }
    }
    failed.push(e.name);
    logLine('warn', 'oss', { event: 'file_failed', export: id, file: e.name, err: lastErr?.message });
  }

  let next = 0;
  const worker = async () => {
    while (!fatal && next < entries.length) {
      const e = entries[next++];
      await one(e);
      await flush();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, worker));
  await flush(true);

  const sec = Math.max(1, Math.round((Date.now() - started) / 1000));
  if (fatal || failed.length) {
    const fatalMsg = fatal ? (fatal as Error).message : '';
    const msg = fatal
      ? `上传被 OSS 拒绝：${fatalMsg}（请检查密钥和目录权限）`
      : `${failed.length} 个文件上传失败（如 ${failed[0]}），可点“继续上传”补传`;
    await ctx.db.query(`update sy_exports set oss_status = 'failed', oss_error = $2, oss_finished_at = now() where id = $1`, [id, msg.slice(0, 500)]);
    logLine('warn', 'oss', { event: 'failed', export: id, done, total: entries.length, failed: failed.length, sec, err: fatalMsg || undefined });
    return;
  }
  await ctx.db.query(`update sy_exports set oss_status = 'done', oss_finished_at = now() where id = $1`, [id]);
  logLine('info', 'oss', { event: 'done', export: id, files: done, skipped, bytes, sec, mbps: Math.round((bytes / 1048576 / sec) * 10) / 10 });
}

/** 服务重启时，上次没传完的上传标记为失败（文件已传的部分保留，继续上传会跳过） */
export async function recoverOssUploads(ctx: AppCtx) {
  await ctx.db.query(
    `update sy_exports set oss_status = 'failed', oss_error = '服务重启，上传中断，可点“继续上传”补传', oss_finished_at = now() where oss_status = 'running'`,
  );
}
