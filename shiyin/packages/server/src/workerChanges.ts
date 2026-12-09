/**
 * 兼职变动记录：谁在什么时候把兼职调了组织、停用 / 启用、改了信息。组织名按当时记下，组织删除后仍能看到原来的名字。
 */
import type { Queryable } from './db';

export type WorkerChangeKind = 'join' | 'org' | 'active' | 'info' | 'home' | 'review';

export async function workerChange(q: Queryable, userId: number, kind: WorkerChangeKind, summary: string, by: number | null) {
  await q.query('insert into sy_worker_changes(user_id, kind, summary, created_by) values ($1, $2, $3, $4)', [userId, kind, summary.slice(0, 500), by]);
}

/** 组织名：null = 未分组 */
export const orgLabel = (name: string | null | undefined) => (name ? `「${name}」` : '未分组');
