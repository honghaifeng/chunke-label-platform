/**
 * 甲方退回（按句）：甲方验收后按句子打回，管理员把这些句子重新放进一个新任务包让人重录。
 *
 * - 只能退回已交付（导出过、有音频编号）且审核通过的录音；
 * - 录音标为 rejected（审核标签“甲方退回”），不再计入兼职的实际时长和结算，也不会再导出；
 * - 句子回到“未录”，移进本批次同区县新建的任务包（未发布，管理员确认后发布），原任务包句数相应减少；
 * - 每条退回记在 client_rejections 台账里（音频编号、兼职、时长、原因、操作人、时间），
 *   兼职“我的”页、管理端兼职列表、结算表、内部明细都能看到，作为扣除时长的依据。
 *
 * 甲方给的退回清单一般是音频文件名 / audio_id，也可能是方言文本：匹配时先按音频编号，对不上再按方言文本。
 */
import type { Queryable } from './db';
import { countyBase, type RegionPy } from './export/datasetInfo';
import { newPackage, refreshPackages } from './packageEdit';

export const CLIENT_REJECT_TAG = '甲方退回';

export class RejectError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

interface DeliveredRow extends RegionPy {
  id: string; sample_no: number; sp_code: string; duration_sec: number; voice_sec: number; recorder_id: number; worker_name: string;
  sentence_id: number; package_id: number; package_seq: number; package_name: string | null; text_dialect: string; line_no: number | null;
  region_id: number; county: string; city: string; province: string;
}

const pad3 = (n: number) => String(n).padStart(3, '0');
const audioIdOf = (r: DeliveredRow) => `${countyBase(r)}_${r.sp_code}_sample${pad3(r.sample_no)}`;

/** 这个批次里已交付、当前有效（审核通过、句子还挂着这条录音）的录音 */
async function delivered(q: Queryable, batchId: number, ids?: string[], packageId?: number) {
  return (await q.query<DeliveredRow>(
    `select c.id, c.sample_no, c.duration_sec, c.voice_sec, c.recorder_id, u.display_name as worker_name, p.code as sp_code,
            s.id as sentence_id, s.package_id, s.text_dialect, s.line_no, k.seq as package_seq, k.name as package_name,
            g.id as region_id, g.dialect_py, g.province, g.province_py, g.city, g.city_py, g.county, g.county_py
       from sy_recordings c
       join sy_sentences s on s.recording_id = c.id and s.id = c.sentence_id
       join sy_packages k on k.id = s.package_id
       join sy_speakers p on p.id = c.speaker_id
       join sy_users u on u.id = c.recorder_id
       join sy_regions g on g.id = c.region_id
      where s.batch_id = $1 and c.status = 'approved' and c.sample_no is not null
        and ($2 is null or c.id in (select value from json_each($2)))
        and ($3 is null or s.package_id = $3)
      order by g.province_py, g.city_py, g.county_py, k.seq, s.seq`,
    [batchId, ids ?? null, packageId ?? null],
  )).rows;
}

const view = (r: DeliveredRow) => ({
  recordingId: r.id, audioId: audioIdOf(r), sentenceId: r.sentence_id, packageId: r.package_id,
  package: r.package_name || `第 ${r.package_seq} 包`, regionId: r.region_id, county: `${r.city || r.province} · ${r.county}`,
  workerId: r.recorder_id, workerName: r.worker_name, text: r.text_dialect, lineNo: r.line_no,
  durationSec: Number(r.duration_sec), voiceSec: Number(r.voice_sec),
});

/** 对不上的行为什么对不上：按音频编号 / 方言文本查这个批次里所有录音和句子 */
async function unmatchedReasons(q: Queryable, batchId: number) {
  const recs = (await q.query<DeliveredRow & { status: string; current: boolean; client_rejected: boolean }>(
    `select c.id, c.sample_no, c.status, p.code as sp_code, g.dialect_py, g.province, g.province_py, g.city, g.city_py, g.county, g.county_py,
            (s.recording_id = c.id) as current,
            exists (select 1 from sy_client_rejections r where r.recording_id = c.id) as client_rejected
       from sy_recordings c join sy_sentences s on s.id = c.sentence_id join sy_speakers p on p.id = c.speaker_id join sy_regions g on g.id = c.region_id
      where s.batch_id = $1 and c.sample_no is not null`,
    [batchId],
  )).rows;
  const byAudio = new Map(recs.map((r) => [audioIdOf(r).toLowerCase(), r]));
  const sents = (await q.query<{ text: string; status: string; rec_status: string | null; sample_no: number | null; pkg_status: string | null; client_rejected: boolean }>(
    `select s.text_dialect as text, s.status, c.status as rec_status, c.sample_no, k.status as pkg_status,
            exists (select 1 from sy_client_rejections r where r.sentence_id = s.id) as client_rejected
       from sy_sentences s left join sy_recordings c on c.id = s.recording_id left join sy_packages k on k.id = s.package_id
      where s.batch_id = $1 and s.status <> 'disabled'`,
    [batchId],
  )).rows;
  const byText = new Map<string, typeof sents>();
  for (const r of sents) byText.set(r.text.trim(), [...(byText.get(r.text.trim()) ?? []), r]);
  return (line: string, tokens: string[]): string => {
    for (const t of tokens) {
      const r = byAudio.get(t);
      if (!r) continue;
      if (r.client_rejected) return '已经退回过';
      if (r.status === 'rejected') return '这条录音已在审核时打回作废，句子重录后有新的音频编号';
      if (!r.current || r.status === 'superseded') return '这条录音已被重录替换，请用新的音频编号';
      return '这条录音现在不能退回';
    }
    const list = byText.get(line) ?? [];
    if (list.length) {
      const st = (x: (typeof list)[number]) => {
        if (x.rec_status === 'approved' && x.sample_no == null) return '已审核通过，但还没交付（没导出过）';
        if (x.rec_status === 'pending_review') return x.pkg_status === 'submitted' ? '已录，任务包还在等审核' : '已录，任务包还在录制中（没提交）';
        if (x.client_rejected) return '已经退回过，正在重录';
        if (!x.rec_status) return '这句还没录';
        return '这句现在不能退回';
      };
      return [...new Set(list.map(st))].join(' / ');
    }
    return tokens.some((t) => /_sample\d+$/.test(t)) ? '找不到这个音频编号（不是这个批次的，或文件名有误）' : '找不到：既不是这个批次的音频编号，也不是这个批次的方言文本';
  };
}

/** 手动选择：这个批次已交付、能退回的录音按 区县 → 任务包 汇总；传 packageId 时返回这个包里的录音 */
export async function deliveredForPick(q: Queryable, batchId: number, packageId?: number) {
  if (packageId) return { recordings: (await delivered(q, batchId, undefined, packageId)).map(view) };
  const rows = await delivered(q, batchId);
  const regions = new Map<number, { regionId: number; county: string; count: number; durationSec: number; packages: Map<number, { packageId: number; package: string; workerNames: Set<string>; count: number; durationSec: number }> }>();
  for (const r of rows) {
    const v = view(r);
    const g = regions.get(v.regionId) ?? { regionId: v.regionId, county: v.county, count: 0, durationSec: 0, packages: new Map() };
    g.count++;
    g.durationSec += v.durationSec;
    const p = g.packages.get(v.packageId) ?? { packageId: v.packageId, package: v.package, workerNames: new Set<string>(), count: 0, durationSec: 0 };
    p.count++;
    p.durationSec += v.durationSec;
    p.workerNames.add(v.workerName);
    g.packages.set(v.packageId, p);
    regions.set(v.regionId, g);
  }
  return {
    regions: [...regions.values()].map((g) => ({ ...g, packages: [...g.packages.values()].map((p) => ({ ...p, workerNames: [...p.workerNames].join('、') })) })),
  };
}

/**
 * 按甲方给的清单找录音：每行一个音频文件名 / audio_id（可带路径和 .wav）或方言文本。
 * 返回匹配上的录音、对不上的行；同一条录音只算一次。
 */
export async function matchClientReject(q: Queryable, batchId: number, text: string) {
  const rows = await delivered(q, batchId);
  const byAudio = new Map(rows.map((r) => [audioIdOf(r).toLowerCase(), r]));
  const byText = new Map<string, DeliveredRow[]>();
  for (const r of rows) {
    const k = r.text_dialect.trim();
    byText.set(k, [...(byText.get(k) ?? []), r]);
  }
  const lines = String(text ?? '').split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).slice(0, 5000);
  const hit = new Map<string, DeliveredRow>();
  const unmatched: Array<{ line: string; reason: string }> = [];
  const why = await unmatchedReasons(q, batchId);
  const ambiguous: string[] = [];
  for (const line of lines) {
    // 一行可能有多个文件名（逗号、空格、制表符分隔）
    const tokens = line.split(/[\s,，;；]+/).map((t) => t.split(/[\\/]/).pop()!.replace(/\.(wav|json|jsonl)$/i, '').toLowerCase()).filter(Boolean);
    const byId = tokens.map((t) => byAudio.get(t)).filter((x): x is DeliveredRow => !!x);
    if (byId.length) {
      for (const r of byId) hit.set(r.id, r);
      continue;
    }
    const t = byText.get(line);
    if (t?.length === 1) hit.set(t[0].id, t[0]);
    else if (t && t.length > 1) ambiguous.push(line);
    else unmatched.push({ line, reason: why(line, tokens) });
  }
  return { matched: [...hit.values()].map(view), unmatched, ambiguous, lines: lines.length };
}

/**
 * 退回：录音作废、句子放进每个区县新建的任务包（未发布）、记台账。
 * 返回退回条数和新建的任务包。调用方负责事务和审计。
 */
export async function clientReject(q: Queryable, batchId: number, userId: number, recordingIds: unknown, reason: unknown) {
  const ids = [...new Set((Array.isArray(recordingIds) ? recordingIds : []).map(String))].filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  if (!ids.length) throw new RejectError('请先选择要退回的录音', 400);
  const why = String(reason ?? '').trim().slice(0, 500);
  if (!why) throw new RejectError('请填写退回原因（如甲方验收意见）', 400);
  // 锁住这些录音所在的任务包，避免同时有人审核 / 退回
  const pk = (await q.query<{ package_id: number }>('select distinct package_id from sy_recordings where id in (select value from json_each($1))', [ids])).rows.map((r) => r.package_id);
  if (pk.length) await q.query('select id from sy_packages where id in (select value from json_each($1))', [pk]);
  const rows = await delivered(q, batchId, ids);
  if (rows.length !== ids.length) throw new RejectError(`有 ${ids.length - rows.length} 条录音不能退回（不属于这个批次、没交付过，或已经退回 / 重录过），请重新匹配`);

  const byRegion = new Map<number, DeliveredRow[]>();
  for (const r of rows) byRegion.set(r.region_id, [...(byRegion.get(r.region_id) ?? []), r]);
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(5, 10).replace('-', '');
  const created: Array<{ id: number; regionId: number; county: string; size: number }> = [];
  for (const [regionId, list] of byRegion) {
    const pid = await newPackage(q, batchId, regionId, false);
    await q.query('update sy_packages set name = $2 where id = $1', [pid, `甲方退回${day}`]);
    await q.query(
      `update sy_sentences set status = 'available', recording_id = null, lease_until = null, package_id = $2 where id in (select value from json_each($1))`,
      [list.map((r) => r.sentence_id), pid],
    );
    await q.query(`update sy_recordings set status = 'rejected', review_tags = $2 where id in (select value from json_each($1))`, [list.map((r) => r.id), JSON.stringify([CLIENT_REJECT_TAG])]);
    for (const r of list) {
      await q.query(
        `insert into sy_client_rejections(batch_id, recording_id, sentence_id, from_package_id, to_package_id, recorder_id, region_id, audio_id, text_dialect, duration_sec, voice_sec, reason, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [batchId, r.id, r.sentence_id, r.package_id, pid, r.recorder_id, regionId, audioIdOf(r), r.text_dialect, r.duration_sec, r.voice_sec, why, userId],
      );
    }
    created.push({ id: pid, regionId, county: `${list[0].city || list[0].province} · ${list[0].county}`, size: list.length });
  }
  await refreshPackages(q, [...new Set([...rows.map((r) => r.package_id), ...created.map((p) => p.id)])]);
  return {
    rejected: rows.length,
    durationSec: rows.reduce((a, r) => a + Number(r.duration_sec), 0),
    workers: new Set(rows.map((r) => r.recorder_id)).size,
    packages: created,
  };
}

/** 台账：批次（batchId）或某个兼职（recorderId）的甲方退回记录 */
export async function listClientRejections(q: Queryable, f: { batchId?: number; recorderId?: number }) {
  return (await q.query(
    `select r.id, r.batch_id as "batchId", b.name as "batchName", r.recording_id as "recordingId", r.audio_id as "audioId", r.text_dialect as text,
            r.duration_sec as "durationSec", r.voice_sec as "voiceSec", r.reason, r.created_at as "createdAt",
            r.recorder_id as "workerId", w.display_name as "workerName", cu.display_name as "createdBy",
            g.city, g.province, g.county,
            r.from_package_id as "fromPackageId", fk.seq as "fromSeq", fk.name as "fromName",
            r.to_package_id as "toPackageId", tk.seq as "toSeq", tk.name as "toName", tk.status as "toStatus"
       from sy_client_rejections r
       join sy_batches b on b.id = r.batch_id
       left join sy_users w on w.id = r.recorder_id
       left join sy_users cu on cu.id = r.created_by
       left join sy_regions g on g.id = r.region_id
       left join sy_packages fk on fk.id = r.from_package_id
       left join sy_packages tk on tk.id = r.to_package_id
      where ($1 is null or r.batch_id = $1) and ($2 is null or r.recorder_id = $2)
      order by r.created_at desc, r.id desc
      limit 2000`,
    [f.batchId ?? null, f.recorderId ?? null],
  )).rows;
}
