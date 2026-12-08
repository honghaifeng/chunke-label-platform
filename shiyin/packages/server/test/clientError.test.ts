/**
 * 手机端存储错误上报：兼职登录后能报，写进审计（client_error）；没登录不行；每人每小时有上限。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { diagLog, uaTag } from '../src/log';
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
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    diagLog.enabled = true;
    const body = { env: { screen: '360x780@3', memGB: 4, net: 'wifi/4g', bgCount: 2, nested: { a: 1 } }, kind: 'idb_write', name: 'InvalidStateError', message: 'The database connection is closing.', ua: 'Mozilla/5.0 HuaweiBrowser MicroMessenger', usage: 1, quota: 2, online: true, path: '/w/packages/1' };
    expect((await w.post('/api/w/client-error', body)).status).toBe(200);
    const rows = (await s.db.query<{ target: string; detail: any }>(`select target, detail from audit_log where action = 'shiyin.client_error'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].target).toBe('idb_write');
    const d = typeof rows[0].detail === 'string' ? JSON.parse(rows[0].detail) : rows[0].detail;
    expect(d).toMatchObject({ name: 'InvalidStateError', online: true });
    expect(d.ua).toContain('MicroMessenger');
    expect(d.env).toMatchObject({ screen: '360x780@3', memGB: 4, bgCount: 2, nested: '[object Object]' });
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('[client-error]'))!;
    expect(line).toContain('kind=idb_write');
    expect(line).toContain('兼职0001');
    expect(line).toContain('InvalidStateError');
    expect(line).toContain('memGB');

    // 接口报错也打一行
    await w.post('/api/w/packages/999999/claim');
    const apiLine = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('[api]'))!;
    expect(apiLine).toContain('status=409 req=POST /api/w/packages/999999/claim user=uid=');
    expect(apiLine).toContain('(兼职0001)');
    diagLog.enabled = false;
    warn.mockRestore();

    for (let i = 0; i < 40; i++) await w.post('/api/w/client-error', body);
    const n = (await s.db.query<{ n: number }>(`select count(*) as n from audit_log where action = 'shiyin.client_error'`)).rows[0].n;
    expect(n).toBe(30);
  });
});

describe('uaTag', () => {
  it('认出微信、华为浏览器、系统和机型', () => {
    expect(uaTag('Mozilla/5.0 (Linux; Android 12; NOH-AN00 Build/HUAWEINOH-AN00; wv) AppleWebKit/537.36 Chrome/111.0.5563.116 Mobile Safari/537.36 XWEB/1110 MMWEBSDK/20231202 MicroMessenger/8.0.47.2560(0x28002F37) WeChat/arm64'))
      .toBe('微信/8.0.47.2560 / Android 12 / NOH-AN00');
    expect(uaTag('Mozilla/5.0 (Linux; Android 10; HarmonyOS; ELS-AN00; HMSCore 6.13.0.302) AppleWebKit/537.36 Chrome/99.0.4844.88 HuaweiBrowser/14.0.5.302 Mobile Safari/537.36'))
      .toContain('华为浏览器/14.0.5.302 / HarmonyOS');
    expect(uaTag('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.49(0x18003133) NetType/WIFI'))
      .toBe('微信/8.0.49 / iOS 17.4 / iPhone');
  });
});
