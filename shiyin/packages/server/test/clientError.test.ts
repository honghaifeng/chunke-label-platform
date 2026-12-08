/**
 * 手机端存储错误上报：兼职登录后能报，写进审计（client_error）；没登录不行；每人每小时有上限。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;
let invite = '';

const PROFILE = (phone: string) => ({
  phone, password: 'Worker123', displayName: `兼职${phone.slice(-4)}`, gender: 'female', age: 45, occupation: '上班族',
  homeProvince: '湖北省', homeCity: '十堰市', homeCounty: '房县',
  longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true,
});

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await admin.post('/api/orgs', { name: '错误上报' });
  invite = (await admin.get('/api/orgs')).body[0].inviteCode;
});
afterAll(async () => { await s.close(); });

describe('client-error', () => {
  it('兼职上报写进审计，超过上限不再写', async () => {
    const anon = s.client();
    expect((await anon.post('/api/w/client-error', { kind: 'idb_write' })).status).toBe(401);

    const w = s.client();
    expect((await w.post(`/api/join/${invite}/register`, PROFILE('13600000001'))).status).toBe(200);
    const body = { kind: 'idb_write', name: 'InvalidStateError', message: 'The database connection is closing.', ua: 'Mozilla/5.0 HuaweiBrowser MicroMessenger', usage: 1, quota: 2, online: true, path: '/w/packages/1' };
    expect((await w.post('/api/w/client-error', body)).status).toBe(200);
    const rows = (await s.db.query<{ target: string; detail: any }>(`select target, detail from audit_log where action = 'shiyin.client_error'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].target).toBe('idb_write');
    const d = typeof rows[0].detail === 'string' ? JSON.parse(rows[0].detail) : rows[0].detail;
    expect(d).toMatchObject({ name: 'InvalidStateError', online: true });
    expect(d.ua).toContain('MicroMessenger');

    for (let i = 0; i < 40; i++) await w.post('/api/w/client-error', body);
    const n = (await s.db.query<{ n: number }>(`select count(*) as n from audit_log where action = 'shiyin.client_error'`)).rows[0].n;
    expect(n).toBe(30);
  });
});
