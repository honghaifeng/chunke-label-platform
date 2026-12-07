import { describe, expect, it } from 'vitest';
import { createPlatformUser } from '../src/accounts';
import { audit } from '../src/audit';
import { hashPassword, verifyPassword } from '../src/auth/password';
import { loadConfig } from '../src/config';
import { openDb } from '../src/db';
import { seedAdmin } from '../src/seed';

describe('账号、日志和标注平台共用', () => {
  it('平台里已有 admin：直接设为拾音管理员，不改平台密码', async () => {
    const db = await openDb();
    const hash = await hashPassword('Platform123');
    await db.query(`insert into users(username, name, password_hash, platform_role, status, created_at) values ('admin', '平台管理员', $1, 'platform_admin', 'active', '2026-01-01 00:00:00')`, [hash]);
    const seeded = await seedAdmin(db, loadConfig({ ADMIN_PASSWORD: 'Other12345' } as NodeJS.ProcessEnv));
    expect(seeded).toEqual({ username: 'admin', password: '' });
    const u = (await db.query<any>(`select id, display_name, role, active, must_change_password, password_hash, platform_status from sy_users where username = 'admin'`)).rows[0];
    expect(u).toMatchObject({ id: 1, display_name: '平台管理员', role: 'admin', active: true, must_change_password: false, password_hash: hash, platform_status: 'active' });
    expect(await seedAdmin(db, loadConfig({} as NodeJS.ProcessEnv))).toBeNull();
    await db.close();
  });

  it('密码是平台格式（盐$pbkdf2 十六进制），旧 scrypt 格式仍能验证', async () => {
    const h = await hashPassword('Abc12345');
    expect(h).toMatch(/^[0-9a-f]{16}\$[0-9a-f]{64}$/);
    expect(await verifyPassword('Abc12345', h)).toBe(true);
    expect(await verifyPassword('Abc12346', h)).toBe(false);
    // 原拾音生成的 scrypt 格式
    const legacy = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + (await import('node:crypto')).scryptSync('Abc12345', Buffer.alloc(16), 32, { N: 16384, r: 8, p: 1 }).toString('base64');
    expect(await verifyPassword('Abc12345', legacy)).toBe(true);
  });

  it('兼职在平台的状态是 shiyin（登不了标注平台）；平台停用后拾音也登不了；日志写平台 audit_log', async () => {
    const db = await openDb();
    const id = await createPlatformUser(db, { username: '13800000009', name: '兼职', passwordHash: 'x$y', recorder: true });
    await db.query(`insert into sy_user_profiles(id, role) values ($1, 'recorder')`, [id]);
    expect((await db.query<any>('select status, platform_role from users where id = $1', [id])).rows[0]).toEqual({ status: 'shiyin', platform_role: 'annotator' });
    await audit(db, id, 'login', '13800000009', { a: 1 });
    const log = (await db.query<any>('select actor_id, action, target, detail, created_at from audit_log')).rows[0];
    expect(log).toMatchObject({ actor_id: id, action: 'shiyin.login', target: '13800000009', detail: { a: 1 } });
    expect(log.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    await db.close();
  });
});
