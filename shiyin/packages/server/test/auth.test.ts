import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
beforeAll(async () => { s = await startTestServer(); });
afterAll(async () => { await s.close(); });

describe('账号与登录', () => {
  it('健康检查包含数据库状态', async () => {
    expect((await s.client().get('/api/health')).body).toEqual({ ok: true, database: 'ok' });
  });

  it('初始管理员首次登录必须先改密码', async () => {
    const c = s.client();
    const u = await c.login('admin', 'Admin12345');
    expect(u.mustChangePassword).toBe(true);
    const blocked = await c.get('/api/users');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('must_change_password');
    expect((await c.post('/api/auth/change-password', { oldPassword: 'Admin12345', newPassword: 'short' })).status).toBe(400);
    expect((await c.post('/api/auth/change-password', { oldPassword: 'Admin12345', newPassword: 'NewAdmin123' })).status).toBe(200);
    expect((await c.get('/api/users')).status).toBe(200);
  });

  it('密码错误返回 401；写操作没有安全请求头被拒', async () => {
    const c = s.client();
    expect((await c.post('/api/auth/login', { username: 'admin', password: 'wrong' })).status).toBe(401);
    expect((await c.post('/api/auth/login', { username: 'admin', password: 'NewAdmin123' }, { csrf: false })).status).toBe(403);
  });

  it('管理员建录音员、绑定区县；录音员不能访问账号管理', async () => {
    const admin = s.client();
    await admin.login('admin', 'NewAdmin123');
    await s.db.query(`insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py) values ('西南官话', 'xinanguanhua', '湖北省', 'hubei', '十堰市', 'shiyan', '竹溪县', 'zhuxixian')`);
    const created = await admin.post('/api/users', { username: 'rec01', displayName: '录音员一', role: 'recorder', regionIds: [1] });
    expect(created.status).toBe(200);
    expect(created.body.tempPassword).toMatch(/^[A-Za-z0-9]{10}$/);
    const list = (await admin.get('/api/users')).body;
    expect(list.find((u: any) => u.username === 'rec01')).toMatchObject({ role: 'recorder', regionIds: [1], mustChangePassword: true });
    expect((await admin.post('/api/users', { username: 'rec01', displayName: 'x', role: 'recorder' })).status).toBe(409);

    const rec = s.client();
    await rec.login('rec01', created.body.tempPassword, 'Recorder123');
    expect((await rec.get('/api/auth/me')).body.user).toMatchObject({ username: 'rec01', role: 'recorder', mustChangePassword: false });
    expect((await rec.get('/api/users')).status).toBe(403);
  });

  it('停用账号后会话立即失效', async () => {
    const admin = s.client();
    await admin.login('admin', 'NewAdmin123');
    const rec = s.client();
    await rec.login('rec01', 'Recorder123');
    const id = (await admin.get('/api/users')).body.find((u: any) => u.username === 'rec01').id;
    expect((await admin.patch(`/api/users/${id}`, { active: false })).status).toBe(200);
    expect((await rec.get('/api/auth/me')).status).toBe(401);
    expect((await rec.post('/api/auth/login', { username: 'rec01', password: 'Recorder123' })).status).toBe(401);
  });

  it('管理员不能停用自己', async () => {
    const admin = s.client();
    const me = await admin.login('admin', 'NewAdmin123');
    expect((await admin.patch(`/api/users/${me.id}`, { active: false })).status).toBe(400);
  });
});
