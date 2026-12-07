import { platformNow, type Queryable } from './db';

/** 操作留痕：登录、改密码、建号、导入、导出、下载等。写进平台的 audit_log，动作名加 shiyin. 前缀以便区分 */
export async function audit(db: Queryable, userId: number | null, action: string, target = '', detail?: unknown) {
  await db.query('insert into audit_log(actor_id, action, target, detail, created_at) values ($1, $2, $3, $4, $5)', [
    userId, `shiyin.${action}`, target, detail === undefined ? '' : JSON.stringify(detail), platformNow(),
  ]);
}
