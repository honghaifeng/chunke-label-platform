/**
 * 交付包规划：算出每个文件的路径和内容、做导出前自检、出验收统计。不读写音频文件本身（打包在 build.ts）。
 *
 * 目录（《交付格式》一、交付目录结构）：
 *   source_{供应商}/{试录|正式}/ds_{YYYYMMDD}/{方言}/{省}/{市}/{区县}/audio/{省}_{市}_{区县}_{spk001}_sample001.wav
 *                                                              /{省}_{市}_{区县}_metadata.jsonl
 *                                                              /{省}_{市}_{区县}_dataset_info.jsonl
 *                                              /{省}/{市}/{省}_{市}_dataset_info.jsonl
 *                                              /{省}/{省}_dataset_info.jsonl
 *   直辖市没有“市”这一级：wuyu/shanghai/qingpuqu/shanghai_qingpuqu_metadata.jsonl
 */
import {
  ageBand, checkDistribution, DEFAULT_QC_CONFIG, hasTextErrors, lintTranscript, SPEAKER_QUOTA_SEC, type Analysis, type DistributionCheck,
} from '@shiyin/shared';
import type { Queryable } from '../db';
import type { BlobStore } from '../storage';
import type { ExportOptions } from './options';

interface Row {
  id: string;
  sample_no: number | null;
  speaker_id: number;
  transcript: string;
  noise_scene: string;
  status: string;
  bytes: number;
  storage_key: string;
  server_analysis: Analysis | null;
  created_at: Date;
  text_dialect: string;
  text_mandarin: string;
  category: string;
  sp_code: string;
  gender: 'male' | 'female';
  age: number;
  name_abbr: string;
  native_province: string;
  native_city: string;
  native_county: string;
  region_id: number;
  dialect: string;
  dialect_py: string;
  area: string;
  province: string;
  province_py: string;
  city: string;
  city_py: string;
  county: string;
  county_py: string;
}

export interface PlanItem {
  recordingId: string;
  sampleNo: number;
  newSampleNo: boolean;
  /** 包内路径 */
  path: string;
  storageKey: string;
  bytes: number;
  voiceSec: number;
  durationSec: number;
}

export interface CountyStats {
  regionId: number;
  name: string;
  dir: string;
  audio: number;
  voiceSec: number;
  avgVoiceSec: number;
  /** 句长分布：实际占比与甲方目标 */
  buckets: Array<{ label: string; count: number; ratio: number; target: number }>;
  categories: Record<string, number>;
  noisyRatio: number;
  speakers: number;
  distribution: DistributionCheck;
  warnings: string[];
}

export interface ExportPlan {
  root: string;
  items: PlanItem[];
  texts: Array<{ path: string; content: string }>;
  excluded: Array<{ recordingId: string; label: string; reasons: string[] }>;
  counties: CountyStats[];
  totals: { audio: number; voiceSec: number; bytes: number };
  speakerSheet: Array<Record<string, string | number>>;
  /** 示例：第一条 metadata，给预览看 */
  sampleMetadata: unknown;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const pad3 = (n: number) => String(n).padStart(3, '0');

/** 句长分布目标（甲方需求四、1.b）：5s 内 5%，5-10s 30%，10-20s 45%，20-30s 17%，30s-1min 3% */
const BUCKETS = [
  { label: '<5s', lo: 0, hi: 5, target: 0.05 },
  { label: '5-10s', lo: 5, hi: 10, target: 0.3 },
  { label: '10-20s', lo: 10, hi: 20, target: 0.45 },
  { label: '20-30s', lo: 20, hi: 30, target: 0.17 },
  { label: '30-60s', lo: 30, hi: Infinity, target: 0.03 },
];

export async function planExport(db: Queryable, store: BlobStore, regionIds: number[], o: ExportOptions): Promise<ExportPlan> {
  const statuses = o.includeUnreviewed ? ['approved', 'pending_review'] : ['approved'];
  const rows = (await db.query<Row>(
    `select c.id, c.sample_no, c.speaker_id, c.transcript, c.noise_scene, c.status, c.bytes, c.storage_key, c.server_analysis, c.created_at,
            s.text_dialect, s.text_mandarin, s.category,
            p.code as sp_code, p.gender, p.age, p.name_abbr, p.native_province, p.native_city, p.native_county,
            g.id as region_id, g.dialect, g.dialect_py, g.area, g.province, g.province_py, g.city, g.city_py, g.county, g.county_py
       from sy_recordings c
       join sy_sentences s on s.id = c.sentence_id
       join sy_speakers p on p.id = c.speaker_id
       join sy_regions g on g.id = c.region_id
      where c.region_id in (select value from json_each($1)) and c.status in (select value from json_each($2))
        and not exists (select 1 from sy_export_items i where i.recording_id = c.id)
      order by g.dialect_py, g.province_py, g.city_py, g.county_py, p.code, c.created_at`,
    [regionIds, statuses],
  )).rows;

  // 已交付过的文本（标注文本重复判无效）和每个发音人已用到的最大 sample 号
  const deliveredTexts = new Set((await db.query<{ t: string }>(
    `select c.transcript as t from sy_export_items i join sy_recordings c on c.id = i.recording_id`,
  )).rows.map((r) => r.t));
  const maxSample = new Map((await db.query<{ speaker_id: number; m: number }>(
    `select speaker_id, max(sample_no) as m from sy_recordings where sample_no is not null group by speaker_id`,
  )).rows.map((r) => [r.speaker_id, r.m]));
  // 发音人累计有效时长（含历史），超 2 小时要提示
  const speakerTotal = new Map((await db.query<{ speaker_id: number; s: number }>(
    `select speaker_id, sum(voice_sec) as s from sy_recordings where status in ('pending_review', 'approved') group by speaker_id`,
  )).rows.map((r) => [r.speaker_id, r.s]));

  const root = `source_${o.supplier}/${o.phase}/ds_${o.dsDate}`;
  const items: PlanItem[] = [];
  const excluded: ExportPlan['excluded'] = [];
  const seenTexts = new Set<string>();
  const metaByCounty = new Map<number, string[]>();
  const countyRows = new Map<number, Array<{ row: Row; voiceSec: number }>>();
  let sampleMetadata: unknown = null;

  for (const r of rows) {
    const municipality = !r.city_py;
    const base = municipality ? `${r.province_py}_${r.county_py}` : `${r.province_py}_${r.city_py}_${r.county_py}`;
    const countyDir = [r.dialect_py, r.province_py, r.city_py, r.county_py].filter(Boolean).join('/');
    const label = `${r.province}${r.city}${r.county} ${r.sp_code} “${r.transcript.slice(0, 16)}”`;
    const a = r.server_analysis;

    // ---------- 自检（硬性项，不过就剔除） ----------
    const reasons: string[] = [];
    if (!a) reasons.push('缺少服务端机检结果');
    else {
      const blocks = a.issues.filter((i) => i.level === 'block');
      if (blocks.length) reasons.push(`机检不通过：${blocks.map((i) => i.message).join('；')}`);
      if (a.voiceSec < DEFAULT_QC_CONFIG.minVoiceSec || a.voiceSec > DEFAULT_QC_CONFIG.maxVoiceSec) reasons.push(`有效时长 ${a.voiceSec}s 不在 2～60s`);
      if (!(a.voiceStartSec >= 0 && a.voiceStartSec < a.voiceEndSec && a.voiceEndSec <= a.durationSec + 1e-6)) reasons.push('语音起止时间异常');
    }
    if (hasTextErrors(lintTranscript(r.transcript))) reasons.push('转写不规范');
    if (!r.text_mandarin.trim()) reasons.push('缺少普通话文本');
    if (deliveredTexts.has(r.transcript)) reasons.push('转写与已交付的录音重复');
    else if (seenTexts.has(r.transcript)) reasons.push('转写与本包内另一条重复');
    if (!(await store.exists(r.storage_key))) reasons.push('录音文件丢失');
    if (reasons.length) {
      excluded.push({ recordingId: r.id, label, reasons });
      continue;
    }
    seenTexts.add(r.transcript);

    // ---------- 文件名：sample 号首次导出时分配，之后固定 ----------
    let sampleNo = r.sample_no;
    const newSampleNo = sampleNo === null;
    if (sampleNo === null) {
      sampleNo = (maxSample.get(r.speaker_id) ?? 0) + 1;
      maxSample.set(r.speaker_id, sampleNo);
    }
    const audioId = `${base}_${r.sp_code}_sample${pad3(sampleNo)}`;
    const fileName = `${o.wavDialectPrefix ? `${r.dialect_py}_` : ''}${audioId}.wav`;
    const analysis = a!;
    const start = o.timing === 'voice' ? r3(analysis.voiceStartSec) : 0;
    const end = o.timing === 'voice' ? r3(analysis.voiceEndSec) : r3(analysis.durationSec);
    const speakerId = o.speakerIdUpper ? r.sp_code.toUpperCase() : r.sp_code;

    const line = {
      audio_id: audioId,
      audio_path: `audio/${fileName}`,
      duration: r3(end - start),
      segments: [{
        segment_id: 1,
        start_time: start,
        end_time: end,
        raw_transcript: r.text_dialect,
        transcript: r.transcript,
        speaker_id: speakerId,
        standardized_text: r.text_mandarin,
        extra_info: {
          language: r.dialect,
          gender: r.gender,
          area: r.area,
          age: r.age,
          省级: r.province,
          地级: r.city || r.province,
          '区/县级': r.county,
          噪音场景: r.noise_scene === '无' ? '无' : o.noisyLabel,
        },
      }],
    };
    sampleMetadata ??= line;
    if (!metaByCounty.has(r.region_id)) metaByCounty.set(r.region_id, []);
    metaByCounty.get(r.region_id)!.push(JSON.stringify(line));
    if (!countyRows.has(r.region_id)) countyRows.set(r.region_id, []);
    countyRows.get(r.region_id)!.push({ row: r, voiceSec: line.duration });

    items.push({
      recordingId: r.id, sampleNo, newSampleNo, path: `${root}/${countyDir}/audio/${fileName}`,
      storageKey: r.storage_key, bytes: r.bytes, voiceSec: line.duration, durationSec: analysis.durationSec,
    });
  }

  // ---------- metadata 与三级 dataset_info ----------
  const texts: ExportPlan['texts'] = [];
  const info = (area: string, language: string, length: number, n: number) =>
    JSON.stringify({ area, language, sample_rate: DEFAULT_QC_CONFIG.targetSampleRate, bit: 16, length: r3(length), audio_number: n });
  const cityAgg = new Map<string, { path: string; area: string; lang: string; len: number; n: number }>();
  const provAgg = new Map<string, { path: string; area: string; lang: string; len: number; n: number }>();
  const counties: CountyStats[] = [];

  for (const [regionId, list] of countyRows) {
    const r = list[0].row;
    const municipality = !r.city_py;
    const base = municipality ? `${r.province_py}_${r.county_py}` : `${r.province_py}_${r.city_py}_${r.county_py}`;
    const countyDir = `${root}/${[r.dialect_py, r.province_py, r.city_py, r.county_py].filter(Boolean).join('/')}`;
    const len = list.reduce((s, x) => s + x.voiceSec, 0);
    texts.push({ path: `${countyDir}/${base}_metadata${o.metaSuffix}.jsonl`, content: metaByCounty.get(regionId)!.join('\n') + '\n' });
    texts.push({ path: `${countyDir}/${base}_dataset_info.jsonl`, content: info(base, r.dialect_py, len, list.length) + '\n' });

    const add = (m: typeof cityAgg, key: string, path: string, area: string) => {
      const cur = m.get(key) ?? { path, area, lang: r.dialect_py, len: 0, n: 0 };
      cur.len += len;
      cur.n += list.length;
      m.set(key, cur);
    };
    if (!municipality) {
      add(cityAgg, `${r.dialect_py}/${r.province_py}/${r.city_py}`, `${root}/${r.dialect_py}/${r.province_py}/${r.city_py}/${r.province_py}_${r.city_py}_dataset_info.jsonl`, `${r.province_py}_${r.city_py}`);
    }
    add(provAgg, `${r.dialect_py}/${r.province_py}`, `${root}/${r.dialect_py}/${r.province_py}/${r.province_py}_dataset_info.jsonl`, r.province_py);

    counties.push(countyStats(regionId, `${r.province}${r.city}${r.county}`, countyDir.slice(root.length + 1), list, speakerTotal));
  }
  for (const agg of [...cityAgg.values(), ...provAgg.values()]) texts.push({ path: agg.path, content: info(agg.area, agg.lang, agg.len, agg.n) + '\n' });

  // ---------- 发音人信息表（其它文件） ----------
  const speakerSheet: ExportPlan['speakerSheet'] = [];
  const seenSpeakers = new Set<number>();
  for (const list of countyRows.values()) {
    for (const { row: r } of list) {
      if (seenSpeakers.has(r.speaker_id)) continue;
      seenSpeakers.add(r.speaker_id);
      speakerSheet.push({
        区县目录: [r.dialect_py, r.province_py, r.city_py, r.county_py].filter(Boolean).join('/'),
        发音人编号: o.speakerIdUpper ? r.sp_code.toUpperCase() : r.sp_code,
        姓名缩写: r.name_abbr,
        性别: r.gender === 'male' ? '男' : '女',
        年龄: r.age,
        籍贯省: r.native_province,
        籍贯市: r.native_city,
        籍贯区县: r.native_county,
      });
    }
  }

  return {
    root, items, texts, excluded, counties,
    totals: { audio: items.length, voiceSec: r3(items.reduce((s, i) => s + i.voiceSec, 0)), bytes: items.reduce((s, i) => s + i.bytes, 0) },
    speakerSheet, sampleMetadata,
  };
}

/** 甲方统计类验收项（不拦截，提示） */
function countyStats(regionId: number, name: string, dir: string, list: Array<{ row: Row; voiceSec: number }>, speakerTotal: Map<number, number>): CountyStats {
  const n = list.length;
  const voiceSec = list.reduce((s, x) => s + x.voiceSec, 0);
  const avg = n ? voiceSec / n : 0;
  const buckets = BUCKETS.map((b) => {
    const count = list.filter((x) => x.voiceSec >= b.lo && x.voiceSec < b.hi).length;
    return { label: b.label, count, ratio: n ? count / n : 0, target: b.target };
  });
  const categories: Record<string, number> = { normal: 0, long: 0, number: 0, proper: 0 };
  for (const x of list) categories[x.row.category] = (categories[x.row.category] ?? 0) + 1;
  const noisy = list.filter((x) => x.row.noise_scene !== '无').length;

  const speakers = new Map<number, Row>();
  for (const x of list) speakers.set(x.row.speaker_id, x.row);
  const d = { young: 0, middle: 0, old: 0, male: 0, female: 0 };
  for (const p of speakers.values()) {
    const b = ageBand(p.age);
    if (b) d[b]++;
    d[p.gender]++;
  }
  const distribution = checkDistribution(d);

  const warnings: string[] = [];
  if (avg < 15) warnings.push(`平均有效时长 ${avg.toFixed(1)}s，低于 15s`);
  for (const b of buckets) if (n >= 20 && Math.abs(b.ratio - b.target) > 0.1) warnings.push(`句长 ${b.label} 占 ${(b.ratio * 100).toFixed(0)}%，目标约 ${(b.target * 100).toFixed(0)}%`);
  const pct = (k: string) => (n ? categories[k] / n : 0);
  if (n >= 20) {
    if (pct('long') < 0.05 || pct('long') > 0.1) warnings.push(`长难句占 ${(pct('long') * 100).toFixed(0)}%，要求 5%～10%`);
    if (pct('number') < 0.05 || pct('number') > 0.1) warnings.push(`数字句占 ${(pct('number') * 100).toFixed(0)}%，要求 5%～10%`);
    if (pct('proper') < 0.1 || pct('proper') > 0.2) warnings.push(`专有名词占 ${(pct('proper') * 100).toFixed(0)}%，要求 10%～20%`);
  }
  // 发音人太少时比例没有意义，不提示
  if (speakers.size >= 5 && !distribution.ok) warnings.push(...distribution.hints);
  for (const [id, p] of speakers) {
    if ((speakerTotal.get(id) ?? 0) > SPEAKER_QUOTA_SEC + 300) warnings.push(`${p.sp_code} 在本区县累计超过 2 小时`);
  }
  return {
    regionId, name, dir, audio: n, voiceSec: r3(voiceSec), avgVoiceSec: r3(avg), buckets, categories,
    noisyRatio: n ? noisy / n : 0, speakers: speakers.size, distribution, warnings,
  };
}
