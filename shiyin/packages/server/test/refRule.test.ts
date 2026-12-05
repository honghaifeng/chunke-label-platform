import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db';
import { migrate } from '../src/db/migrations';
import { estimateRefSec } from '../src/import/refDuration';

describe('甲方参考时长规则：普通话汉字数 × 0.25 秒', () => {
  it('数字、字母、标点不计', () => {
    expect(estimateRefSec('明天你来时，把剪刀带上。')).toBe(2.5);
    expect(estimateRefSec('从家里到菜市场大约8公里。')).toBe(2.75);
    expect(estimateRefSec('OK!')).toBeNull();
  });

  const real = join(__dirname, '../../../testkit/private/需求包/试录-春客11-16');
  it.skipIf(!existsSync(real))('和真实需求包 xlsx 里的预估时长逐句一致', () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    let n = 0;
    for (const f of walk(real).filter((p) => p.endsWith('.xlsx'))) {
      const sheet = new AdmZip(readFileSync(f)).readAsText('xl/worksheets/sheet1.xml');
      for (const row of (sheet.match(/<x:row[\s\S]*?<\/x:row>/g) ?? []).slice(1)) {
        const v = [...row.matchAll(/<x:v>([^<]*)<\/x:v>/g)].map((m) => m[1]);
        expect(estimateRefSec(v[3])).toBe(Number(v[0])); // A 列时长，H 列（第 4 个值）普通话
        n++;
      }
    }
    expect(n).toBe(100);
  });

  it('迁移给以前导入、没有参考时长的句子补上', async () => {
    const db = await openDb();
    await db.query(`insert into sy_regions(dialect, dialect_py, province, province_py, county, county_py) values ('西南官话', 'xngh', '湖北省', 'hb', '巴东县', 'bd')`);
    await db.query(`insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values (1, 1, '我今儿天胃不太舒服。', '我今天胃不太舒服。'), (1, 2, '好嘛', 'OK')`);
    await db.query(`update sy_sentences set ref_duration_sec = null`);
    await db.query(`delete from sy_schema_migrations where id = 'sy_003_ref_duration_backfill'`);
    expect(await migrate(db)).toEqual(['sy_003_ref_duration_backfill']);
    expect((await db.query<{ r: number | null }>('select ref_duration_sec as r from sy_sentences order by seq')).rows.map((x) => x.r)).toEqual([2, null]);
    await db.close();
  });
});
