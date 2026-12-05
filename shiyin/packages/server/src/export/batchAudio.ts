/**
 * 按批次导出语音包，交给标注平台做标注、质检和最终交付。
 *
 * 目录沿用甲方需求包的结构，把甲方给的 metadata.jsonl 模板逐行回填：
 *   {批次名}/{市拼音}/{区县拼音}/{省}_{市}_{区县}_metadata.jsonl
 *   {批次名}/{市拼音}/{区县拼音}/audio/{省}_{市}_{区县}_{spk001}_sample001.wav
 *   {批次名}/拾音明细.csv          ← 每条录音的兼职、任务包、是否强制提交、机检问题
 * 只放已录的句子（没录的不出现在 jsonl 里），行序保持甲方原始顺序。
 */
import type { Analysis } from '@shiyin/shared';
import type { Queryable } from '../db';
import type { PlanItem } from './plan';

interface Row {
  id: string;
  sample_no: number | null;
  speaker_id: number;
  transcript: string;
  noise_scene: string;
  forced: boolean;
  bytes: number;
  storage_key: string;
  duration_sec: number;
  voice_sec: number;
  server_analysis: Analysis;
  created_at: Date;
  exported_at: Date | null;
  line_no: number | null;
  template: Record<string, unknown> | null;
  text_dialect: string;
  text_mandarin: string;
  package_id: number;
  package_seq: number;
  sp_code: string;
  gender: string;
  age: number;
  worker_id: number;
  worker_name: string;
  org_name: string | null;
  dialect: string;
  area: string;
  province: string;
  province_py: string;
  city: string;
  city_py: string;
  county: string;
  county_py: string;
}

export interface BatchExportOptions {
  /** 只导出上次之后新录的 */
  onlyNew: boolean;
  /** 只导出审核通过的任务包（默认）；否则也导出待审核、录制中的 */
  reviewedOnly: boolean;
  /** 包含强制提交（机检没过）的录音 */
  includeForced: boolean;
  /** “有噪音”写成什么 */
  noisyLabel: string;
  /**
   * 时间戳口径（甲方 PDF 默认 voice）：
   * voice = start_time/end_time 是文件里有效发声段的起止，duration = 有效发声时长（end - start），不含首尾静音；
   * file  = start_time = 0、end_time = duration = 整个音频文件的时长
   */
  timing: 'voice' | 'file';
}

export interface BatchExportPlan {
  root: string;
  items: PlanItem[];
  texts: Array<{ path: string; content: string }>;
  speakerSheet: [];
  counties: Array<{ name: string; dir: string; area: string; audio: number; durationSec: number; voiceSec: number; forced: number }>;
  totals: { audio: number; durationSec: number; voiceSec: number; bytes: number; forced: number; skippedForced: number };
  recordingIds: string[];
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const pad3 = (n: number) => String(n).padStart(3, '0');
const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function planBatchExport(db: Queryable, batchId: number, batchName: string, o: BatchExportOptions): Promise<BatchExportPlan> {
  const rows = (await db.query<Row>(
    `select c.id, c.sample_no, c.speaker_id, c.transcript, c.noise_scene, c.forced, c.bytes, c.storage_key, c.duration_sec, c.voice_sec,
            c.server_analysis, c.created_at, c.exported_at,
            s.line_no, s.template, s.text_dialect, s.text_mandarin, s.package_id, k.seq as package_seq,
            p.code as sp_code, p.gender, p.age, u.id as worker_id, u.display_name as worker_name, o.name as org_name,
            g.dialect, g.area, g.province, g.province_py, g.city, g.city_py, g.county, g.county_py
       from sy_recordings c
       join sy_sentences s on s.id = c.sentence_id and s.recording_id = c.id
       join sy_packages k on k.id = s.package_id
       join sy_speakers p on p.id = c.speaker_id
       join sy_users u on u.id = c.recorder_id
       left join sy_organizations o on o.id = u.org_id
       join sy_regions g on g.id = c.region_id
      where s.batch_id = $1 and c.status in ('pending_review', 'approved') and (not $2 or k.status = 'approved')
      order by g.province_py, g.city_py, g.county_py, s.line_no nulls last, s.seq`,
    [batchId, o.reviewedOnly],
  )).rows;

  const maxSample = new Map((await db.query<{ speaker_id: number; m: number }>(
    `select speaker_id, max(sample_no) as m from sy_recordings where sample_no is not null group by speaker_id`,
  )).rows.map((r) => [r.speaker_id, r.m]));

  // 批次名做目录名：去掉文件名里不允许的字符
  const root = batchName.replace(/[\\/:*?"<>|]/g, '_').trim() || `batch_${batchId}`;
  const items: PlanItem[] = [];
  const meta = new Map<string, { dir: string; file: string; lines: string[]; name: string; area: string; durationSec: number; voiceSec: number; forced: number }>();
  const csv: string[] = ['audio_id,区县,任务包,句序号,兼职ID,兼职姓名,组织,发音人,性别,年龄,录音时长秒,有效时长秒,强制提交,机检问题,噪音场景,录制时间'];
  let skippedForced = 0;

  for (const r of rows) {
    if (o.onlyNew && r.exported_at) continue;
    if (r.forced && !o.includeForced) {
      skippedForced++;
      continue;
    }
    const base = r.city_py ? `${r.province_py}_${r.city_py}_${r.county_py}` : `${r.province_py}_${r.county_py}`;
    const dir = `${root}/${r.city_py || r.province_py}/${r.county_py}`;
    let sampleNo = r.sample_no;
    const newSampleNo = sampleNo === null;
    if (sampleNo === null) {
      sampleNo = (maxSample.get(r.speaker_id) ?? 0) + 1;
      maxSample.set(r.speaker_id, sampleNo);
    }
    const audioId = `${base}_${r.sp_code}_sample${pad3(sampleNo)}`;
    const a = r.server_analysis;
    const start = o.timing === 'file' ? 0 : r3(a.voiceStartSec);
    const end = o.timing === 'file' ? r3(a.durationSec) : r3(a.voiceEndSec);

    // 回填甲方模板：保留甲方原有字段与顺序，只填空着的
    const tpl = (r.template ?? { audio_id: '', audio_path: '', duration: null, segments: [{}] }) as Record<string, unknown>;
    const seg0 = ((tpl.segments as Array<Record<string, unknown>> | undefined)?.[0] ?? {}) as Record<string, unknown>;
    const ex = (seg0.extra_info ?? {}) as Record<string, unknown>;
    // 字段顺序按甲方模板（数据库 jsonb 会把键重新排序，所以这里显式按顺序写；模板里多出来的键接在后面）
    const extra = withRest({
      language: ex.language || r.dialect,
      gender: r.gender,
      area: ex.area || r.area,
      age: r.age,
      省级: ex['省级'] || r.province,
      地级: ex['地级'] || r.city || r.province,
      '区/县级': ex['区/县级'] || r.county,
      噪音场景: r.noise_scene === '无' ? '无' : o.noisyLabel,
    }, ex);
    const segment = withRest({
      segment_id: 1,
      start_time: start,
      end_time: end,
      raw_transcript: seg0.raw_transcript ?? r.text_dialect,
      transcript: r.transcript,
      speaker_id: r.sp_code.toUpperCase(),
      standardized_text: seg0.standardized_text ?? r.text_mandarin,
      extra_info: extra,
    }, seg0);
    const line = withRest({
      audio_id: audioId,
      audio_path: `audio/${audioId}.wav`,
      duration: r3(end - start),
      segments: [segment],
    }, tpl);
    const key = `${dir}/${base}_metadata.jsonl`;
    if (!meta.has(key)) meta.set(key, { dir, file: key, lines: [], name: `${r.province}${r.city}${r.county}`, area: String(extra.area ?? ''), durationSec: 0, voiceSec: 0, forced: 0 });
    const m = meta.get(key)!;
    m.lines.push(JSON.stringify(line));
    m.durationSec += r.duration_sec;
    m.voiceSec += r.voice_sec;
    if (r.forced) m.forced++;

    items.push({
      recordingId: r.id, sampleNo, newSampleNo, path: `${dir}/audio/${audioId}.wav`, storageKey: r.storage_key,
      bytes: r.bytes, voiceSec: r.voice_sec, durationSec: r.duration_sec,
    });
    const blocks = (a.issues ?? []).filter((i) => i.level === 'block').map((i) => i.message).join('；');
    csv.push([
      audioId, `${r.province}${r.city}${r.county}`, r.package_seq, r.line_no ?? '', r.worker_id, r.worker_name, r.org_name ?? '',
      r.sp_code, r.gender === 'male' ? '男' : '女', r.age, r3(r.duration_sec), r3(r.voice_sec), r.forced ? '是' : '', blocks,
      r.noise_scene, new Date(r.created_at).toISOString(),
    ].map(csvCell).join(','));
  }

  const texts = [...meta.values()].map((m) => ({ path: m.file, content: m.lines.join('\n') + '\n' }));
  // Excel 打开 CSV 需要 BOM 才不乱码（这个文件给人看，不是交付格式）
  if (items.length) texts.push({ path: `${root}/拾音明细.csv`, content: '﻿' + csv.join('\r\n') + '\r\n' });
  return {
    root, items, texts, speakerSheet: [],
    counties: [...meta.values()].map((m) => ({ name: m.name, dir: m.dir.slice(root.length + 1), area: m.area, audio: m.lines.length, durationSec: r3(m.durationSec), voiceSec: r3(m.voiceSec), forced: m.forced })),
    totals: {
      audio: items.length,
      durationSec: r3(items.reduce((s, i) => s + i.durationSec, 0)),
      voiceSec: r3(items.reduce((s, i) => s + i.voiceSec, 0)),
      bytes: items.reduce((s, i) => s + i.bytes, 0),
      forced: [...meta.values()].reduce((s, m) => s + m.forced, 0),
      skippedForced,
    },
    recordingIds: items.map((i) => i.recordingId),
  };
}

/** 先按给定顺序放已知字段，再把模板里其余的字段（甲方以后可能加的）按原样接在后面 */
function withRest<T extends Record<string, unknown>>(ordered: T, template: Record<string, unknown>): T & Record<string, unknown> {
  const out: Record<string, unknown> = { ...ordered };
  for (const [k, v] of Object.entries(template)) if (!(k in out)) out[k] = v;
  return out as T & Record<string, unknown>;
}
