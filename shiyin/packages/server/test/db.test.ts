import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db';
import { migrate } from '../src/db/migrations';

describe('数据库迁移', () => {
  it('在内存 SQLite 上建出全部 sy_ 表（账号、日志用平台的 users/audit_log），重复执行不报错', async () => {
    const db = await openDb();
    const t = await db.query<{ table_name: string }>(`select name as table_name from sqlite_master where type = 'table' and substr(name, 1, 3) = 'sy_' order by 1`);
    expect(t.rows.map((r) => r.table_name)).toEqual([
      'sy_batch_export_items', 'sy_batches', 'sy_client_rejections', 'sy_export_items', 'sy_exports', 'sy_label_tasks', 'sy_organizations', 'sy_orthography', 'sy_package_claims', 'sy_packages', 'sy_recorder_regions', 'sy_recordings', 'sy_regions', 'sy_review_drafts', 'sy_schema_migrations', 'sy_sentences', 'sy_sessions', 'sy_speakers', 'sy_user_profiles', 'sy_worker_changes',
    ]);
    expect(await migrate(db)).toEqual([]);
    const c = await db.query<{ n: number }>('select count(*) as n from sy_users');
    expect(c.rows[0].n).toBe(0);
    await db.close();
  });

  it('事务出错会回滚', async () => {
    const db = await openDb();
    await expect(db.tx(async (q) => {
      await q.query(`insert into users(username, name, password_hash, created_at) values ('a', 'A', 'x', '2026-01-01 00:00:00')`);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect((await db.query<{ n: number }>('select count(*) as n from users')).rows[0].n).toBe(0);
    await db.close();
  });

  it('同一区县的语料文本不能重复', async () => {
    const db = await openDb();
    await db.query(`insert into sy_regions(dialect, dialect_py, province, province_py, county, county_py) values ('吴语', 'wuyu', '上海市', 'shanghai', '青浦区', 'qingpuqu')`);
    await db.query(`insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values (1, 1, '侬好。', '你好。')`);
    await expect(db.query(`insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values (1, 2, '侬好。', '你好。')`)).rejects.toThrow();
    await db.close();
  });

  it('rowCount：SELECT 返回行数，UPDATE 返回影响行数', async () => {
    const db = await openDb();
    await db.query(`insert into users(username, name, password_hash, created_at) values ('a', 'A', 'x', ''), ('b', 'B', 'x', '')`);
    await db.query(`insert into sy_user_profiles(id, role) values (1, 'admin'), (2, 'qc')`);
    expect((await db.query('select 1 from sy_users')).rowCount).toBe(2);
    expect((await db.query("select 1 from sy_users where username = 'zzz'")).rowCount).toBe(0);
    expect((await db.query("update sy_user_profiles set active = false where role = 'qc'")).rowCount).toBe(1);
    expect((await db.query("update sy_user_profiles set active = false where role = 'zzz'")).rowCount).toBe(0);
    await db.close();
  });
});
