import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;

const PROFILE = (phone: string, extra: object = {}) => ({
  phone, password: 'Worker123', displayName: `兼职${phone.slice(-4)}`, gender: 'female', age: 45, occupation: '上班族',
  homeProvince: '湖北省', homeCity: '十堰市', homeCounty: '竹溪县', consent: true, ...extra,
});

type Org = { id: number; name: string; inviteCode: string; members: number; joinedToday: number; joined7d: number; leaderName: string | null };
const orgs = async () => (await admin.get('/api/orgs')).body as Org[];
const byName = async (n: string) => (await orgs()).find((o) => o.name === n)!;
const workerId = async (phone: string) => (await admin.get('/api/workers')).body.find((w: { phone: string }) => w.phone === phone).id as number;

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
});
afterAll(async () => { await s.close(); });

describe('组织管理', () => {
  it('新建带负责人；改名、改负责人；重名 409', async () => {
    expect((await admin.post('/api/orgs', { name: '甲组', leaderName: '张老师', leaderPhone: '13900000000', note: '十堰渠道' })).status).toBe(200);
    expect((await admin.post('/api/orgs', { name: '乙组' })).status).toBe(200);
    const a = await byName('甲组');
    expect(a.leaderName).toBe('张老师');
    expect((await admin.patch(`/api/orgs/${a.id}`, { name: '乙组' })).status).toBe(409);
    expect((await admin.patch(`/api/orgs/${a.id}`, { leaderPhone: 'abc' })).status).toBe(400);
    expect((await admin.patch(`/api/orgs/${a.id}`, { name: '甲一组', leaderName: '' })).status).toBe(200);
    const a2 = await byName('甲一组');
    expect(a2.id).toBe(a.id);
    expect(a2.leaderName).toBeNull();
  });

  it('报名统计；停止报名提示 410；已注册的手机号提示不会换组织', async () => {
    const a = await byName('甲一组');
    const b = await byName('乙组');
    expect((await s.client().post(`/api/join/${a.inviteCode}/register`, PROFILE('13700000001'))).status).toBe(200);
    expect((await s.client().post(`/api/join/${a.inviteCode}/register`, PROFILE('13700000002'))).status).toBe(200);
    const a3 = await byName('甲一组');
    expect(a3.members).toBe(2);
    expect(a3.joinedToday).toBe(2);
    expect(a3.joined7d).toBe(2);
    // 同组织再报名
    const same = await s.client().post(`/api/join/${a.inviteCode}/register`, PROFILE('13700000001'));
    expect(same.status).toBe(409);
    expect(same.body.error).toBe('这个手机号已经注册过，请直接登录');
    // 别的组织的链接
    const other = await s.client().post(`/api/join/${b.inviteCode}/register`, PROFILE('13700000001'));
    expect(other.status).toBe(409);
    expect(other.body.error).toContain('需要换组织请联系管理员');
    expect(other.body.error).not.toContain('甲一组');
    // 停止报名
    await admin.patch(`/api/orgs/${b.id}`, { active: false });
    const g = await s.client().get(`/api/join/${b.inviteCode}`);
    expect(g.status).toBe(410);
    expect(g.body.error).toContain('暂停报名');
    expect((await s.client().post(`/api/join/${b.inviteCode}/register`, PROFILE('13700000009'))).status).toBe(410);
    expect((await s.client().get('/api/join/zzzzzzzz')).status).toBe(404);
    await admin.patch(`/api/orgs/${b.id}`, { active: true });
  });

  it('删除组织：有成员要先选去向；成员调过去并留下原组织名', async () => {
    const a = await byName('甲一组');
    const b = await byName('乙组');
    expect((await admin.post(`/api/orgs/${a.id}/delete`)).status).toBe(400);
    expect((await admin.post(`/api/orgs/${a.id}/delete`, { moveTo: a.id })).status).toBe(400);
    const r = await admin.post(`/api/orgs/${a.id}/delete`, { moveTo: b.id });
    expect(r.status).toBe(200);
    expect(r.body.moved).toBe(2);
    expect((await orgs()).some((o) => o.id === a.id)).toBe(false);
    expect((await s.client().get(`/api/join/${a.inviteCode}`)).status).toBe(404);
    const id = await workerId('13700000001');
    const w = (await admin.get('/api/workers')).body.find((x: { id: number }) => x.id === id);
    expect(w.orgName).toBe('乙组');
    const ch = (await admin.get(`/api/workers/${id}/changes`)).body as Array<{ kind: string; summary: string; byName: string }>;
    expect(ch[0].summary).toBe('组织「甲一组」被删除，调到「乙组」');
    expect(ch.at(-1)!.summary).toBe('通过「甲一组」的邀请链接注册');
    expect(ch.at(-1)!.byName).toBe('本人');
    // 没有成员的组织直接删
    await admin.post('/api/orgs', { name: '空组' });
    expect((await admin.post(`/api/orgs/${(await byName('空组')).id}/delete`)).status).toBe(200);
    // 删成未分组
    await admin.post('/api/orgs', { name: '丙组' });
    const c = await byName('丙组');
    await admin.post('/api/workers/move', { ids: [id], orgId: c.id });
    expect((await admin.get(`/api/workers/${id}/changes`)).body[0].summary).toBe('从「乙组」调到「丙组」');
    expect((await admin.post(`/api/orgs/${c.id}/delete`, { moveTo: null })).status).toBe(200);
    expect((await admin.get('/api/workers')).body.find((x: { id: number }) => x.id === id).orgId).toBeNull();
  });
});

describe('兼职管理', () => {
  it('批量停用并收回进行中的包；批量启用；批量审核权限', async () => {
    const id1 = await workerId('13700000001');
    const id2 = await workerId('13700000002');
    await s.db.query(`insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py) values ('西南官话', 'xinanguanhua', '湖北省', 'hubei', '十堰市', 'shiyan', '竹溪县', 'zhuxixian')`);
    const region = (await s.db.query<{ id: number }>('select id from sy_regions limit 1')).rows[0].id;
    const batch = (await s.db.query<{ id: number }>(`insert into sy_batches(name, package_size) values ('停用测试', 10) returning id`)).rows[0].id;
    const pkg = (await s.db.query<{ id: number }>(
      `insert into sy_packages(batch_id, region_id, seq, size, status, claimed_by, claimed_at) values ($1, $2, 1, 10, 'claimed', $3, now()) returning id`, [batch, region, id1],
    )).rows[0].id;
    const r = await admin.post('/api/workers/active', { ids: [id1, id2], active: false, reclaim: true });
    expect(r.body).toEqual({ changed: 2, reclaimed: 1 });
    expect((await s.db.query<{ status: string }>('select status from sy_packages where id = $1', [pkg])).rows[0].status).toBe('open');
    expect((await admin.get(`/api/workers/${id1}/changes`)).body[0].summary).toBe('停用账号，收回进行中的任务包 1 个');
    // 停用后不能登录
    expect((await s.client().post('/api/auth/login', { username: '13700000001', password: 'Worker123' })).status).not.toBe(200);
    expect((await admin.post('/api/workers/active', { ids: [id1, id2], active: true })).body.changed).toBe(2);
    expect((await admin.post('/api/workers/active', { ids: [], active: true })).status).toBe(400);
    expect((await admin.post('/api/workers/review', { ids: [id1, id2], canReview: true })).body.changed).toBe(2);
    const ws = (await admin.get('/api/workers')).body as Array<{ id: number; canReview: boolean }>;
    expect(ws.filter((w) => w.canReview).length).toBe(2);
  });

  it('改基本信息：校验、手机号查重、改手机号后用新号登录、记变动', async () => {
    const id1 = await workerId('13700000001');
    expect((await admin.patch(`/api/workers/${id1}/info`, { age: 18 })).status).toBe(400);
    expect((await admin.patch(`/api/workers/${id1}/info`, { gender: 'x' })).status).toBe(400);
    expect((await admin.patch(`/api/workers/${id1}/info`, { phone: '13700000002' })).status).toBe(409);
    expect((await admin.patch(`/api/workers/${id1}/info`, { phone: '123' })).status).toBe(400);
    const r = await admin.patch(`/api/workers/${id1}/info`, { displayName: '王小花', phone: '13700000011', gender: 'male', age: 50 });
    expect(r.body.changed).toBe(true);
    expect((await admin.patch(`/api/workers/${id1}/info`, { age: 50 })).body.changed).toBe(false);
    const ch = (await admin.get(`/api/workers/${id1}/changes`)).body[0];
    expect(ch.kind).toBe('info');
    expect(ch.summary).toBe('姓名 兼职0001 → 王小花；手机号 13700000001 → 13700000011；性别 女 → 男；年龄 45 → 50');
    const w = s.client();
    expect((await w.post('/api/auth/login', { username: '13700000011', password: 'Worker123' })).status).toBe(200);
    expect((await s.client().post('/api/auth/login', { username: '13700000001', password: 'Worker123' })).status).not.toBe(200);
  });
});
