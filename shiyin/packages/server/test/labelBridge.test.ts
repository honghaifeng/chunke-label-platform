import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db';
import { labelStatus, syncPackageToLabel } from '../src/labelBridge';

/** 标注平台相关表（按平台 app/ 里的结构，只列推送用到的列） */
const PLATFORM = `
create table projects(id integer primary key autoincrement, code text unique not null, name text not null, modality text not null,
  description text not null default '', owner_id integer, status text not null default 'active', label_config text not null default '{}',
  created_at text not null, tenant_id integer, lang text not null default '');
create table project_members(project_id integer not null, user_id integer not null, project_role text not null, primary key(project_id, user_id));
create table tasks(id integer primary key autoincrement, project_id integer not null, name text not null, media_path text not null default '',
  media_type text not null default 'audio', duration real not null default 0, status text not null default 'pending', assignee_id integer,
  reviewer_id integer, priority text not null default 'normal', batch text not null default '', created_at text not null, updated_at text not null,
  external_id text not null default '', qc_node text not null default '', deleted integer not null default 0);
create table annotations(id integer primary key autoincrement, task_id integer not null, user_id integer not null, payload text not null default '{}',
  prelabel text not null default '{}', status text not null default 'draft', version integer not null default 1, created_at text not null, updated_at text not null);
create table annotation_segments(id integer primary key autoincrement, task_id integer not null, annotation_id integer, idx integer not null,
  "start" real not null, "end" real not null, speaker text not null default '', text text not null default '', status text not null default 'pending',
  qc_note text not null default '', easy integer not null default 0, created_at text not null, updated_at text not null);
create table delivery_batches(id integer primary key autoincrement, project_id integer not null, code text not null, name text not null,
  task_count integer not null default 0, hours real not null default 0, status text not null default 'pending', acceptor_id integer,
  created_by integer, created_at text not null, updated_at text not null, unique(project_id, code));
create table delivery_nodes(id integer primary key autoincrement, batch_id integer not null, project_id integer not null, name text not null,
  task_count integer not null default 0, hours real not null default 0, accuracy real, cer real, status text not null default 'pending',
  acceptor text not null default '', created_at text not null)`;

const REC1 = '00000000-0000-4000-8000-000000000001';
const REC2 = '00000000-0000-4000-8000-000000000002';

/** 一个已审核通过的任务包：2 句都录了，1 条审核通过、1 条机检没过 */
async function seed(db: Db) {
  await db.query(`insert into users(username, name, password_hash, created_at) values ('admin', '管理员', 'x', ''), ('13800000001', '兼职', 'x', '')`);
  await db.query(`insert into sy_user_profiles(id, role) values (1, 'admin'), (2, 'recorder')`);
  await db.query(`insert into sy_regions(dialect, dialect_py, area, province, province_py, city, city_py, county, county_py) values ('西南官话', 'xngh', '湖广片', '湖北省', 'hb', '恩施州', 'es', '咸丰县', 'xf')`);
  await db.query(`insert into sy_batches(name, package_size, status) values ('春客 Demo', 2, 'published')`);
  await db.query(`insert into sy_packages(batch_id, region_id, seq, size, status, claimed_by) values (1, 1, 1, 2, 'approved', 2)`);
  await db.query(`insert into sy_speakers(region_id, code, name_abbr, gender, age, native_province, native_city, native_county, residence, long_term_local, occupation,
                   parents_local, preschool_dialect, other_dialects, literate, consent_version, consent_at, user_id)
                  values (1, 'spk001', 'zs', 'female', 40, '湖北省', '恩施州', '咸丰县', '咸丰县', 1, '农民', 1, 1, 0, 1, 'v1', now(), 2)`);
  const texts = ['吃饭没得', '莫慌'];
  for (let i = 0; i < texts.length; i++) {
    await db.query(`insert into sy_sentences(region_id, seq, text_dialect, text_mandarin, batch_id, package_id, line_no, status) values (1, $1, $2, $3, 1, 1, $1, 'done')`, [i + 1, texts[i], `普通话${i + 1}`]);
  }
  const rec = (id: string, sentence: number, status: string) => db.query(
    `insert into sy_recordings(id, sentence_id, speaker_id, region_id, recorder_id, storage_key, sha256, bytes, duration_sec, voice_sec, transcript, noise_scene,
       status, client_analysis, server_analysis, device, client_created_at, package_id)
     values ($1, $2, 1, 1, 2, $3, $1, 100, 3.5, 2.2, $4, 'quiet', $5, '{}', $6, '{}', now(), 1)`,
    [id, sentence, `recordings/1/${id}.wav`, texts[sentence - 1], status, { voiceStartSec: 0.4, voiceEndSec: 2.6 }],
  );
  await rec(REC1, 1, 'approved');
  await rec(REC2, 2, 'machine_failed');
}

describe('审核通过的录音推到标注平台', () => {
  it('平台表不在：什么都不做', async () => {
    const db = await openDb();
    await seed(db);
    expect(await db.tx((q) => syncPackageToLabel(q, 1, 1, '/data/files'))).toBeNull();
    expect(await labelStatus(db, 1)).toMatchObject({ ready: false, projectId: null, synced: 0, pending: 1 });
    await db.close();
  });

  it('建项目、交付批次、任务、预标注；重复推送不重复建', async () => {
    const db = await openDb();
    for (const stmt of PLATFORM.split(';')) await db.query(stmt);
    await seed(db);
    const files = '/data/shiyin/files';
    expect(await db.tx((q) => syncPackageToLabel(q, 1, 1, files))).toEqual({ projectId: 1, created: 1 });
    expect(await db.tx((q) => syncPackageToLabel(q, 1, 1, files))).toEqual({ projectId: 1, created: 0 });

    expect((await db.query<any>('select code, name, modality, owner_id, lang, label_config from projects')).rows).toEqual([
      { code: 'SHIYIN-BATCH-1', name: '拾音 · 春客 Demo', modality: 'audio', owner_id: 1, lang: '西南官话', label_config: '{"source":"shiyin","batchId":1}' },
    ]);
    expect((await db.query<any>('select user_id, project_role from project_members')).rows).toEqual([{ user_id: 1, project_role: 'manager' }]);
    expect((await db.query<any>('select code, name, task_count from delivery_batches')).rows).toEqual([{ code: 'SHIYIN-PKG-1', name: '湖北省恩施州咸丰县 · 第1包', task_count: 1 }]);
    expect((await db.query<any>('select count(*) as n from delivery_nodes')).rows[0].n).toBe(1);

    const t = (await db.query<any>('select id, name, media_path, duration, status, batch, external_id from tasks')).rows;
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ name: '咸丰县 · 第1包 · 第1句 · spk001', duration: 3.5, status: 'pending', batch: 'SHIYIN-PKG-1', external_id: REC1 });
    expect(t[0].media_path.replace(/\\/g, '/')).toMatch(new RegExp(`shiyin/files/recordings/1/${REC1}\\.wav$`));

    const a = (await db.query<any>('select status, payload from annotations')).rows[0];
    expect(a.status).toBe('draft');
    expect(JSON.parse(a.payload)).toMatchObject({
      source: 'shiyin', sourceRecordingId: REC1, rawTranscript: '吃饭没得', standardizedText: '普通话1', dialect: '西南官话', area: '湖广片',
      region: '湖北省恩施州咸丰县', segments: [{ start: 0.4, end: 2.6, text: '吃饭没得', speaker: 'spk001' }],
    });
    expect((await db.query<any>('select idx, "start", "end", speaker, text from annotation_segments')).rows).toEqual([{ idx: 1, start: 0.4, end: 2.6, speaker: 'spk001', text: '吃饭没得' }]);
    expect(await labelStatus(db, 1)).toEqual({ ready: true, projectId: 1, synced: 1, pending: 0 });
    await db.close();
  });
});
