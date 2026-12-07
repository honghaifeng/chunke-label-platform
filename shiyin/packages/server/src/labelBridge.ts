/**
 * 拾音 → 标注平台：任务包审核通过时，包里的录音直接写进平台的项目/任务表，标注端（mark）马上能看到、能标。
 * 做法照搬平台自己的 publish_batch_to_vendor（app/collection_imports.py）：
 * - 一个拾音批次 = 平台一个音频项目（code SHIYIN-BATCH-{批次id}）；审核人作为项目经理加入项目；
 * - 一个任务包 = 平台一个交付批次（delivery_batches + delivery_nodes），code SHIYIN-PKG-{包id}；
 * - 一条审核通过的录音 = 一条待标注任务（tasks），external_id 是录音 id，media_path 是 wav 的绝对路径；
 *   预标注（annotations 草稿 + annotation_segments 一段）：文字是甲方原文，起止是机检的有效发声段。
 * - sy_label_tasks 记录录音 → 任务的对应关系，重复推送不会重复建任务。
 * 平台的表不存在（单独跑拾音、测试）时什么都不做。
 */
import path from 'node:path';
import { platformNow, type Queryable } from './db';

const PLATFORM_TABLES = ['projects', 'project_members', 'tasks', 'annotations', 'annotation_segments', 'delivery_batches', 'delivery_nodes'];

export const projectCode = (batchId: number) => `SHIYIN-BATCH-${batchId}`;

/** 平台启动时（app/db.py init）才补上的列；平台还没升级到带这些列的版本时先不推，之后在批次页“补推” */
const PLATFORM_COLUMNS: Array<[string, string]> = [['tasks', 'external_id'], ['tasks', 'qc_node'], ['projects', 'lang']];

export async function labelPlatformReady(q: Queryable): Promise<boolean> {
  const r = await q.query<{ n: number }>(
    `select count(*) as n from sqlite_master where type = 'table' and name in (select value from json_each($1))`, [PLATFORM_TABLES],
  );
  if (r.rows[0].n !== PLATFORM_TABLES.length) return false;
  for (const [table, column] of PLATFORM_COLUMNS) {
    if (!(await q.query(`select 1 from pragma_table_info($1) where name = $2`, [table, column])).rowCount) return false;
  }
  return true;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export interface SyncResult {
  projectId: number;
  created: number;
}

/**
 * 把一个已审核通过的任务包推到标注平台。actorId 是平台账号（账号两边共用），作为项目负责人/预标注人。
 * 只推还没推过的录音；包不是 approved 或平台表不在时返回 null。必须在事务里调用。
 */
export async function syncPackageToLabel(q: Queryable, packageId: number, actorId: number, filesDir: string): Promise<SyncResult | null> {
  if (!(await labelPlatformReady(q))) return null;
  const pkg = (await q.query<{ id: number; seq: number; status: string; batch_id: number; batch_name: string; province: string; city: string; county: string; dialect: string; area: string }>(
    `select k.id, k.seq, k.status, k.batch_id, b.name as batch_name, g.province, g.city, g.county, g.dialect, g.area
       from sy_packages k join sy_batches b on b.id = k.batch_id join sy_regions g on g.id = k.region_id where k.id = $1`, [packageId],
  )).rows[0];
  if (!pkg || pkg.status !== 'approved') return null;

  const recs = (await q.query<{ id: string; storage_key: string; duration_sec: number; transcript: string; noise_scene: string; forced: boolean;
    server_analysis: { voiceStartSec?: number; voiceEndSec?: number } | null; seq: number; text_dialect: string; text_mandarin: string; line_no: number | null; speaker_code: string; gender: string; age: number }>(
    `select c.id, c.storage_key, c.duration_sec, c.transcript, c.noise_scene, c.forced, c.server_analysis,
            s.seq, s.text_dialect, s.text_mandarin, s.line_no, p.code as speaker_code, p.gender, p.age
       from sy_recordings c join sy_sentences s on s.id = c.sentence_id join sy_speakers p on p.id = c.speaker_id
      where c.package_id = $1 and c.status = 'approved' and not exists (select 1 from sy_label_tasks t where t.recording_id = c.id)
      order by s.seq`, [packageId],
  )).rows;

  const now = platformNow();
  const code = projectCode(pkg.batch_id);
  let projectId = (await q.query<{ id: number }>('select id from projects where code = $1', [code])).rows[0]?.id;
  if (!projectId) {
    projectId = (await q.query<{ id: number }>(
      `insert into projects(code, name, modality, description, owner_id, status, label_config, lang, created_at)
       values ($1, $2, 'audio', $3, $4, 'active', $5, $6, $7) returning id`,
      [code, `拾音 · ${pkg.batch_name}`, `拾音方言采集交付 · 批次 ${pkg.batch_id}`, actorId,
        JSON.stringify({ source: 'shiyin', batchId: pkg.batch_id }), pkg.dialect, now],
    )).rows[0].id;
  }
  await q.query(`insert or ignore into project_members(project_id, user_id, project_role) values ($1, $2, 'manager')`, [projectId, actorId]);
  if (!recs.length) return { projectId, created: 0 };

  const region = `${pkg.province}${pkg.city}${pkg.county}`;
  const hours = r3(recs.reduce((a, r) => a + r.duration_sec, 0) / 3600);
  const dCode = `SHIYIN-PKG-${pkg.id}`;
  const existing = (await q.query<{ id: number }>('select id from delivery_batches where project_id = $1 and code = $2', [projectId, dCode])).rows[0];
  if (existing) {
    await q.query('update delivery_batches set task_count = task_count + $2, hours = hours + $3, updated_at = $4 where id = $1', [existing.id, recs.length, hours, now]);
    await q.query('update delivery_nodes set task_count = task_count + $2, hours = hours + $3 where batch_id = $1', [existing.id, recs.length, hours]);
  } else {
    const name = `${region} · 第${pkg.seq}包`;
    const dId = (await q.query<{ id: number }>(
      `insert into delivery_batches(project_id, code, name, task_count, hours, status, created_by, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'pending', $6, $7, $7) returning id`,
      [projectId, dCode, name, recs.length, hours, actorId, now],
    )).rows[0].id;
    await q.query(
      `insert into delivery_nodes(batch_id, project_id, name, task_count, hours, status, acceptor, created_at) values ($1, $2, $3, $4, $5, 'pending', '', $6)`,
      [dId, projectId, name, recs.length, hours, now],
    );
  }

  for (const r of recs) {
    const a = r.server_analysis ?? {};
    const start = r3(Number.isFinite(a.voiceStartSec) ? a.voiceStartSec! : 0);
    const end = r3(Number.isFinite(a.voiceEndSec) && a.voiceEndSec! > start ? a.voiceEndSec! : r.duration_sec);
    const speaker = r.speaker_code;
    const taskId = (await q.query<{ id: number }>(
      `insert into tasks(project_id, name, media_path, media_type, duration, status, assignee_id, reviewer_id, priority, batch, created_at, updated_at, external_id, qc_node)
       values ($1, $2, $3, 'audio', $4, 'pending', null, null, 'normal', $5, $6, $6, $7, '') returning id`,
      [projectId, `${pkg.county} · 第${pkg.seq}包 · 第${r.seq}句 · ${speaker}`, path.resolve(filesDir, r.storage_key), r3(r.duration_sec), dCode, now, r.id],
    )).rows[0].id;
    const segment = { start, end, text: r.transcript, spk: speaker, speaker };
    const payload = {
      segments: [segment], rawTranscript: r.text_dialect, standardizedText: r.text_mandarin, source: 'shiyin', sourceRecordingId: r.id,
      dialect: pkg.dialect, area: pkg.area, region, lineNo: r.line_no, noiseScene: r.noise_scene, forced: r.forced,
      gender: r.gender, age: r.age,
    };
    const annId = (await q.query<{ id: number }>(
      `insert into annotations(task_id, user_id, payload, prelabel, status, version, created_at, updated_at)
       values ($1, $2, $3, '{}', 'draft', 1, $4, $4) returning id`,
      [taskId, actorId, JSON.stringify(payload), now],
    )).rows[0].id;
    await q.query(
      `insert into annotation_segments(task_id, annotation_id, idx, "start", "end", speaker, text, status, qc_note, easy, created_at, updated_at)
       values ($1, $2, 1, $3, $4, $5, $6, 'pending', '', 0, $7, $7)`,
      [taskId, annId, start, end, speaker, r.transcript, now],
    );
    await q.query('insert into sy_label_tasks(recording_id, project_id, task_id) values ($1, $2, $3)', [r.id, projectId, taskId]);
  }
  return { projectId, created: recs.length };
}

/** 批次在标注平台的情况：项目 id、已推送条数、审核通过但还没推送的条数 */
export async function labelStatus(q: Queryable, batchId: number) {
  const ready = await labelPlatformReady(q);
  const projectId = ready ? ((await q.query<{ id: number }>('select id from projects where code = $1', [projectCode(batchId)])).rows[0]?.id ?? null) : null;
  const n = (await q.query<{ synced: number; pending: number }>(
    `select count(t.recording_id) as synced, count(*) - count(t.recording_id) as pending
       from sy_recordings c join sy_packages k on k.id = c.package_id left join sy_label_tasks t on t.recording_id = c.id
      where k.batch_id = $1 and k.status = 'approved' and c.status = 'approved'`, [batchId],
  )).rows[0];
  return { ready, projectId, synced: n.synced, pending: n.pending };
}
