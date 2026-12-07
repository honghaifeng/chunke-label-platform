/**
 * 账号写入：账号本体在标注平台的 users 表（用户名、姓名、密码），拾音的角色和兼职档案在 sy_user_profiles，
 * 两边 id 相同。读取统一用视图 sy_users。
 */
import { platformNow, type Queryable } from './db';

/**
 * 拾音建的兼职账号在平台里的状态：不是 active，登录不了标注平台；拾音自己照常登录。
 * 管理员、质检员建成平台的普通 active 账号（平台角色 annotator，平台权限由平台管理员另行分配）。
 */
export const RECORDER_PLATFORM_STATUS = 'shiyin';
/** 拾音能登录的平台账号状态（平台停用的账号拾音也登录不了） */
export const LOGIN_PLATFORM_STATUS = ['active', RECORDER_PLATFORM_STATUS];

export async function createPlatformUser(q: Queryable, a: { username: string; name: string; passwordHash: string; recorder: boolean }): Promise<number> {
  const r = await q.query<{ id: number }>(
    `insert into users(username, name, password_hash, platform_role, status, created_at) values ($1, $2, $3, 'annotator', $4, $5) returning id`,
    [a.username, a.name, a.passwordHash, a.recorder ? RECORDER_PLATFORM_STATUS : 'active', platformNow()],
  );
  return r.rows[0].id;
}

export async function setPassword(q: Queryable, id: number, passwordHash: string, mustChange: boolean): Promise<boolean> {
  const r = await q.query('update users set password_hash = $1 where id = $2 and exists (select 1 from sy_user_profiles where id = $2)', [passwordHash, id]);
  if (!r.rowCount) return false;
  await q.query('update sy_user_profiles set must_change_password = $1 where id = $2', [mustChange, id]);
  return true;
}
