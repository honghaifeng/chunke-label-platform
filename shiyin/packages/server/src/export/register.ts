/**
 * 导出登记的并发控制：一次只跑一个导出任务，sample 号不能重复分配。
 *
 * 规划（planExport / planBatchExport）要逐个检查录音文件，耗时较长，放在事务外做；
 * 登记时在写事务里再核对两件事：
 *   1. 没有正在跑的导出；
 *   2. 规划之后没有别的导出登记过（sample 号只在登记导出时分配，期间没有新导出就说明规划算出的 sample 号仍然有效）。
 * 任何一条不满足就不登记，让管理员重试。最后兜底：撞了唯一索引（如 sample 号）也按“请重试”处理，不报 500。
 *
 * 串行化：SQLite 版的 db.tx 本身就是 BEGIN IMMEDIATE，并且进程内只有一个连接、事务排队执行，
 * 两个登记不会交错，所以不需要 PG 版的 advisory 锁。
 */
import type { Db, Queryable } from '../db';
import { isUniqueViolation } from '../db';

/** 规划前记下当前最大的导出 id，登记时用来判断期间有没有别的导出 */
export async function lastExportId(db: Queryable): Promise<number> {
  return (await db.query<{ n: number }>('select coalesce(max(id), 0) as n from sy_exports')).rows[0].n;
}

export async function registerExport<T>(db: Db, seenId: number, fn: (q: Queryable) => Promise<T>): Promise<{ ok: T } | { busy: string }> {
  try {
    return await db.tx(async (q) => {
      if ((await q.query(`select 1 from sy_exports where status = 'running'`)).rowCount) return { busy: '已有导出任务在进行，请等它完成' };
      if ((await lastExportId(q)) !== seenId) return { busy: '刚有别的导出任务登记，数据已变化，请重新点一次导出' };
      return { ok: await fn(q) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { busy: '导出登记冲突（可能有别的导出同时登记），请重新点一次导出' };
    throw err;
  }
}
