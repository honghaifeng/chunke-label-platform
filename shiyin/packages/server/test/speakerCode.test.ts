import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrations';
import { nextSpeakerCode } from '../src/speakerCode';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;

beforeAll(async () => {
  s = await startTestServer();
  await s.db.query(`insert into sy_regions(dialect, dialect_py, area, province, province_py, city, city_py, county, county_py) values
    ('西南官话', 'xinanguanhua', '', '湖北省', 'hubei', '十堰市', 'shiyan', '竹溪县', 'zhuxixian'),
    ('西南官话', 'xinanguanhua', '', '湖北省', 'hubei', '宜昌市', 'yichang', '兴山县', 'xingshanxian'),
    ('西南官话', 'xinanguanhua', '', '湖北省', 'hubei', '宜昌市', 'yichang', '宜都市', 'yidushi')`);
});
afterAll(async () => { await s.close(); });

let userSeq = 0;
async function user(): Promise<number> {
  userSeq++;
  const id = (await s.db.query<{ id: number }>(
    `insert into users(username, name, password_hash, created_at) values ($1, $1, 'x', '2026-01-01 00:00:00') returning id`, [`spk_u${userSeq}`],
  )).rows[0].id;
  await s.db.query(`insert into sy_user_profiles(id, role) values ($1, 'recorder')`, [id]);
  return id;
}
async function speaker(regionId: number, code: string, userId: number | null): Promise<number> {
  return (await s.db.query<{ id: number }>(
    `insert into sy_speakers(region_id, code, name_abbr, gender, age, native_province, native_city, native_county, residence, long_term_local,
                          occupation, parents_local, preschool_dialect, other_dialects, literate, consent_version, consent_at, user_id)
     values ($1, $2, 'x', 'female', 40, '湖北省', '', '', '', true, '农民', true, true, false, true, 'v1', now(), $3) returning id`,
    [regionId, code, userId],
  )).rows[0].id;
}
const codes = async () => (await s.db.query<{ id: number; region_id: number; code: string }>('select id, region_id, code from sy_speakers order by id')).rows;

describe('发音人编号全局唯一', () => {
  it('迁移把“每个区县从 spk001 起编”重编成全局编号：按建档顺序，一人一号，之后取最大号续号', async () => {
    const u1 = await user();
    const u2 = await user();
    const u3 = await user();
    // 旧数据：三个区县各一人，都是 spk001；u1 在两个区县都有记录；另有一条管理员录入（无账号）的发音人
    await speaker(1, 'spk001', u1);
    await speaker(2, 'spk001', u2);
    await speaker(3, 'spk001', u3);
    await speaker(3, 'spk002', u1);
    await speaker(1, 'spk002', null);
    await s.db.query("delete from sy_schema_migrations where id = 'sy_006_global_speaker_code'");
    expect(await migrate(s.db)).toEqual(['sy_006_global_speaker_code']);
    expect((await codes()).map((r) => `${r.region_id}:${r.code}`)).toEqual(['1:spk001', '2:spk002', '3:spk003', '3:spk001', '1:spk004']);
    // 新的人从 spk005 续号
    expect(await nextSpeakerCode(s.db, await user())).toBe('spk005');
  });

  it('新取号：不同区县的不同人不重号；同一个人在别的区县沿用原编号；无账号的发音人各取新号', async () => {
    const [a, b] = [await user(), await user()];
    const ca = await nextSpeakerCode(s.db, a);
    await speaker(1, ca, a);
    const cb = await nextSpeakerCode(s.db, b);
    await speaker(2, cb, b);
    expect(ca).not.toBe(cb);
    expect(await nextSpeakerCode(s.db, a)).toBe(ca);
    const n1 = await nextSpeakerCode(s.db, null);
    await speaker(3, n1, null);
    const n2 = await nextSpeakerCode(s.db, null);
    expect(new Set([ca, cb, n1, n2]).size).toBe(4);
    // 全表没有两个不同的人共用一个编号
    const rows = (await s.db.query<{ code: string; who: string }>(
      `select code, coalesce(cast(user_id as text), 'speaker' || id) as who from sy_speakers`,
    )).rows;
    const owner = new Map<string, string>();
    for (const r of rows) {
      expect(owner.get(r.code) ?? r.who).toBe(r.who);
      owner.set(r.code, r.who);
    }
  });
});
