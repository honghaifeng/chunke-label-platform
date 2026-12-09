/**
 * 导出 zip 自动清理：一个全量交付包可能十几 GB，和其它生产服务共用磁盘，不能一直留着。
 * - 生成完成超过保留天数（EXPORT_KEEP_DAYS，默认 7 天）的 zip 删除；
 * - 作废、失败的导出立即删除（作废时路由里直接删，这里兜底）。
 * 只删文件，导出记录、交付台账（哪条录音导出过、sample 号）都保留；需要时重新导出即可（不勾“只导出新增”）。
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db';
import { ossUploadRunning } from './ossUpload';

export const exportZipPath = (dataDir: string, id: number) => path.join(dataDir, 'exports', `${id}.zip`);

/** 删一个导出的 zip 并记下清理时间（文件已不在也算清理成功） */
export async function purgeExportFile(db: Db, dataDir: string, id: number): Promise<void> {
  await rm(exportZipPath(dataDir, id), { force: true });
  await rm(`${exportZipPath(dataDir, id)}.part`, { force: true });
  await db.query('update sy_exports set purged_at = now() where id = $1 and purged_at is null', [id]);
}

/** 清理到期、作废、失败的导出文件，返回清理的个数 */
export async function purgeExports(db: Db, dataDir: string, keepDays: number): Promise<number> {
  const due = (await db.query<{ id: number }>(
    `select id from sy_exports
      where purged_at is null and (status in ('voided', 'failed') or (status = 'done' and finished_at < ts_add(now(), -$1 * 86400)))`,
    [keepDays],
  )).rows;
  let n = 0;
  for (const { id } of due) {
    // 正在上传到甲方 OSS 的包先不删，下一轮再清
    if (ossUploadRunning() === id) continue;
    try {
      await purgeExportFile(db, dataDir, id);
      n++;
    } catch (err) {
      console.error('[export] 清理导出文件失败', id, err);
    }
  }
  if (n) console.log(`[export] 已清理 ${n} 个过期/作废的导出文件`);
  return n;
}
