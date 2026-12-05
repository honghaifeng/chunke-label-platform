import type { Config } from './config';
import type { Db } from './db';
import { createPlatformUser } from './accounts';
import { generatePassword, hashPassword } from './auth/password';

/**
 * 拾音里还没有任何账号时，设一个初始管理员。
 * 平台里已有同名账号（ADMIN_USERNAME，一般是 admin）：直接把它设为拾音管理员，沿用平台密码，返回 password 为空。
 * 没有：新建平台账号，密码取 ADMIN_PASSWORD，没设则随机生成并打印到日志一次；首次登录必须改密码。
 */
export async function seedAdmin(db: Db, config: Config): Promise<{ username: string; password: string } | null> {
  const n = (await db.query<{ n: number }>('select count(*) as n from sy_user_profiles')).rows[0].n;
  if (n > 0) return null;
  return db.tx(async (q) => {
    const existing = (await q.query<{ id: number }>('select id from users where username = $1', [config.adminUsername])).rows[0];
    if (existing) {
      await q.query(`insert into sy_user_profiles(id, role) values ($1, 'admin')`, [existing.id]);
      return { username: config.adminUsername, password: '' };
    }
    const password = config.adminPassword || generatePassword();
    const id = await createPlatformUser(q, { username: config.adminUsername, name: '管理员', passwordHash: await hashPassword(password), recorder: false });
    await q.query(`insert into sy_user_profiles(id, role, must_change_password) values ($1, 'admin', true)`, [id]);
    return { username: config.adminUsername, password };
  });
}
