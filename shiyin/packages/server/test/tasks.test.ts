import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let rec: ReturnType<typeof s.client>;
let speakerId: number;

beforeAll(async () => {
  s = await startTestServer();
  const admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await s.db.query(`insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py) values ('西南官话', 'xinanguanhua', '湖北省', 'hubei', '十堰市', 'shiyan', '竹溪县', 'zhuxixian')`);
  for (let i = 1; i <= 12; i++) await s.db.query('insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values (1, $1, $2, $3)', [i, `句${i}。`, `句${i}。`]);
  const a = await admin.post('/api/users', { username: 'r1', displayName: 'r1', role: 'recorder', regionIds: [1] });
  rec = s.client();
  await rec.login('r1', a.body.tempPassword, 'Recorder123');
  speakerId = (await rec.post('/api/regions/1/speakers', {
    nameAbbr: 'A', gender: 'male', age: 45, occupation: '司机', nativeProvince: '湖北省', nativeCity: '十堰市', nativeCounty: '竹溪县', residence: '城关',
    longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true,
  })).body.id;
});
afterAll(async () => { await s.close(); });

describe('批量派句（断网也能继续录）', () => {
  it('一次取 5 句，按序号排好', async () => {
    const r = await rec.post('/api/regions/1/tasks/next', { speakerId, count: 5 });
    expect(r.body.tasks.map((t: any) => t.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('再取时排除手里已有的：续租的不重复给，不够从池子补', async () => {
    const r = await rec.post('/api/regions/1/tasks/next', { speakerId, count: 3, exclude: [1, 2, 3] });
    // 句 1～3 的 id 是 1～3；手里有它们，应拿到名下剩下的 4、5，再从池子补 6
    expect(r.body.tasks.map((t: any) => t.seq)).toEqual([4, 5, 6]);
  });

  it('刚提交还在上传队列里的句子不会被再次返回（真机发现的问题）', async () => {
    // 模拟：句 1 已录完在排队上传，手机只剩句 2～6
    const r = await rec.post('/api/regions/1/tasks/next', { speakerId, count: 1, exclude: [1] });
    expect(r.body.tasks[0].seq).toBe(2);
  });

  it('每次最多 10 句', async () => {
    const r = await rec.post('/api/regions/1/tasks/next', { speakerId, count: 50 });
    expect(r.body.tasks).toHaveLength(10);
  });
});
