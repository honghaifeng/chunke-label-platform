/**
 * 按批次导出：直接产出甲方交付格式，导出一次即可交付（《千城方言数据交付格式》+ 测试通过的样例 Source_hangzhouchunke）。
 *
 *   source_{供应商}/{试录|正式}/ds_{YYYYMMDD}/{方言}/{省}/{市}/{区县}/audio/{省}_{市}_{区县}_{spk001}_sample001.wav
 *                                                              /{省}_{市}_{区县}_metadata.jsonl
 *                                                              /{省}_{市}_{区县}_dataset_info.jsonl
 *                                              /{省}/{市}/{省}_{市}_dataset_info.jsonl
 *                                              /{省}/{省}_dataset_info.jsonl
 *   source_{供应商}/其它文件/发音人信息.xlsx    ← speakerSheet 开关（默认不带，甲方要求时勾选）
 * 交付包里只放交付格式要求的东西；兼职、组织、强制提交、机检问题这些内部数据走“内部明细”（internalDetail.ts），不进交付包。
 * 直辖市没有“市”这一级。目录、文件名、dataset_info 汇总规则见 datasetInfo.ts（与交付导出 plan.ts 共用）。
 *
 * metadata 逐行回填甲方模板（sentences.template）：字段顺序按样例，模板里甲方额外加的字段原样接在后面。
 * 只放已录的句子，行序保持甲方原始顺序。导出前用 validateDelivery 按交付格式“校验准则”自检。
 */
import { hasTextErrors, lintTranscript, type Analysis } from '@shiyin/shared';
import type { Queryable } from '../db';
import type { BlobStore } from '../storage';
import { countyBase, countyInfoText, countyRelDir, deliveryRoot, metadataName, upperInfoTexts, type RegionPy, type TextFile } from './datasetInfo';
import { speakerSheetRow, type PlanItem } from './plan';

interface Row {
  id: string;
  sample_no: number | null;
  speaker_id: number;
  transcript: string;
  noise_scene: string;
  forced: boolean;
  bytes: number;
  storage_key: string;
  duration_sec: number | null;
  voice_sec: number;
  server_analysis: Analysis | null;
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
  name_abbr: string;
  native_province: string;
  native_city: string;
  native_county: string;
  worker_id: number;
  worker_name: string;
  org_name: string | null;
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
   * 时间戳口径（默认 file，与测试通过的样例一致）：
   * file  = start_time = 0、end_time = duration = 整个音频文件的时长；
   * voice = start_time/end_time 是文件里有效发声段的起止，duration = end - start
   */
  timing: 'voice' | 'file';
  /** source_ 后面的供应商拼音（必填，小写字母和数字） */
  supplier: string;
  /** 一级目录：试录 / 正式（默认取批次的阶段） */
  phase: '试录' | '正式';
  /** 日期分区 ds_YYYYMMDD，第 N 次返修提交写 ds_YYYYMMDD_N（默认北京时间今天） */
  dsDate: string;
  /** speaker_id 写大写 SPK001；默认 false，与样例和文件名一致写 spk001 */
  speakerIdUpper: boolean;
  /** metadata 文件名后缀：默认空；测试阶段曾要求 _train */
  metaSuffix: string;
  /** 附带发音人信息表（其它文件/发音人信息.xlsx）。默认不带，甲方要求时勾选 */
  speakerSheet: boolean;
  /** 只导出这些区县（空 = 全部）。甲方验收按区县判定，合格的区县单独打包先交 */
  regionIds: number[];
  /** 只导出这些任务包（空 = 不限）。推送时按区县选任务包，和 regionIds 同时给时两个条件都要满足 */
  packageIds: number[];
}

/** 日期分区：ds_20261015；第 N 次返修提交 ds_20261015_N（甲方命名规范） */
export const DS_RE = /^\d{8}(_[1-9]\d{0,2})?$/;

/** 区县 id 列表：数组或逗号分隔的字符串 */
const parseIds = (v: unknown): number[] => {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
};

/** 北京时间今天 YYYYMMDD */
export const todayBeijing = (now = new Date()) => new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');

const bool = (v: unknown, def: boolean) => {
  if (v === undefined || v === null || v === '') return def;
  if (v === true || v === 'true' || v === '1' || v === 1) return true;
  if (v === false || v === 'false' || v === '0' || v === 0) return false;
  return def;
};

/** 解析导出选项（body 或 query 都行）；batchPhase 是批次的阶段，作为 phase 默认值 */
export function normalizeBatchOptions(b: Record<string, unknown> | undefined, batchPhase: string, now = new Date()): { error: string } | { options: BatchExportOptions } {
  const supplier = String(b?.supplier ?? '').trim();
  if (!/^[a-z0-9]{1,40}$/.test(supplier)) return { error: '请填写供应商拼音（只能是小写字母和数字，如 hangzhouchunke）' };
  const phase = String(b?.phase ?? '').trim() || (batchPhase === '正式' ? '正式' : '试录');
  if (phase !== '试录' && phase !== '正式') return { error: '阶段只能是“试录”或“正式”' };
  const dsDate = String(b?.dsDate ?? '').trim() || todayBeijing(now);
  if (!DS_RE.test(dsDate)) return { error: '日期分区格式为 YYYYMMDD，返修提交写 YYYYMMDD_N（如 20261015_1）' };
  const metaSuffix = String(b?.metaSuffix ?? '').trim();
  if (!/^[_a-z0-9]{0,20}$/.test(metaSuffix)) return { error: 'metadata 后缀只能是小写字母、数字和下划线，如 _train' };
  const timing = b?.timing === undefined || b?.timing === '' ? 'file' : b.timing;
  if (timing !== 'file' && timing !== 'voice') return { error: '时间戳口径只能是 file 或 voice' };
  return {
    options: {
      onlyNew: bool(b?.onlyNew, true),
      reviewedOnly: bool(b?.reviewedOnly, true),
      includeForced: bool(b?.includeForced, true),
      noisyLabel: String(b?.noisyLabel ?? '有噪音').trim().slice(0, 20) || '有噪音',
      timing,
      supplier,
      phase,
      dsDate,
      speakerIdUpper: bool(b?.speakerIdUpper, false),
      metaSuffix,
      speakerSheet: bool(b?.speakerSheet, false),
      regionIds: parseIds(b?.regionIds),
      packageIds: parseIds(b?.packageIds),
    },
  };
}

export interface BatchExportPlan {
  /** source_{供应商} */
  top: string;
  /** source_{供应商}/{阶段}/ds_{日期} */
  root: string;
  items: PlanItem[];
  texts: TextFile[];
  speakerSheet: Array<Record<string, string | number>>;
  /** 发音人信息表在包内的路径（其它文件下） */
  sheetPath: string;
  counties: Array<{ name: string; dir: string; area: string; audio: number; durationSec: number; voiceSec: number; length: number; forced: number }>;
  totals: { audio: number; durationSec: number; voiceSec: number; bytes: number; forced: number; skippedForced: number; segmentSec: number };
  recordingIds: string[];
  /** 自检警告用的事实（validateDelivery 汇总成 warnings） */
  facts: { badTranscripts: string[]; noArea: string[]; overQuota: string[] };
  /** 提醒的明细（预估接口给页面用，内部看，不进交付包） */
  issues: {
    badTranscripts: Array<{ audioId: string; text: string; problems: string[]; packageId: number; workerName: string | null }>;
    overQuota: Array<{ place: string; spCode: string; workerName: string | null; voiceSec: number }>;
  };
}

const BOM = String.fromCharCode(0xfeff);
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const pad3 = (n: number) => String(n).padStart(3, '0');
/** 发音人有效时长上限（甲方：同一区县同一发音人不超过 2 小时） */
const SPEAKER_LIMIT_SEC = 2 * 3600;

/** 时间字段写成 3 位小数（样例：0.000、1.950）；JSON 数值不变，只是书写形式 */
const TIME_KEYS = new Set(['duration', 'start_time', 'end_time']);
const MARK = String.fromCharCode(0x2063) + 'R3' + String.fromCharCode(0x2063); // 不可见分隔符，JSON.stringify 不会转义它
export function metadataLine(obj: unknown): string {
  return JSON.stringify(obj, (k, v) => (TIME_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v) ? `${MARK}${v.toFixed(3)}${MARK}` : v))
    .replace(new RegExp(`"${MARK}(-?[0-9.]+)${MARK}"`, 'g'), '$1');
}

export async function planBatchExport(db: Queryable, batchId: number, o: BatchExportOptions): Promise<BatchExportPlan> {
  const rows = (await db.query<Row>(
    `select c.id, c.sample_no, c.speaker_id, c.transcript, c.noise_scene, c.forced, c.bytes, c.storage_key, c.duration_sec, c.voice_sec,
            c.server_analysis, c.created_at, c.exported_at,
            s.line_no, s.template, s.text_dialect, s.text_mandarin, s.package_id, k.seq as package_seq,
            p.code as sp_code, p.gender, p.age, p.name_abbr, p.native_province, p.native_city, p.native_county,
            u.id as worker_id, u.display_name as worker_name, o.name as org_name,
            g.id as region_id, g.dialect, g.dialect_py, g.area, g.province, g.province_py, g.city, g.city_py, g.county, g.county_py
       from sy_recordings c
       join sy_sentences s on s.id = c.sentence_id and s.recording_id = c.id
       join sy_packages k on k.id = s.package_id
       join sy_speakers p on p.id = c.speaker_id
       join sy_users u on u.id = c.recorder_id
       left join sy_organizations o on o.id = u.org_id
       join sy_regions g on g.id = c.region_id
      where s.batch_id = $1 and c.status in ('pending_review', 'approved') and (not $2 or k.status = 'approved')
        and (json_array_length($3) = 0 or c.region_id in (select value from json_each($3)))
        and (json_array_length($4) = 0 or s.package_id in (select value from json_each($4)))
      order by g.dialect_py, g.province_py, g.city_py, g.county_py, s.line_no nulls last, s.seq`,
    [batchId, o.reviewedOnly, o.regionIds, o.packageIds],
  )).rows;

  const maxSample = new Map((await db.query<{ speaker_id: number; m: number }>(
    `select speaker_id, max(sample_no) as m from sy_recordings where sample_no is not null group by speaker_id`,
  )).rows.map((r) => [r.speaker_id, r.m]));
  // 发音人累计有效时长（含历史与别的批次），超 2 小时提示
  const speakerTotal = new Map((await db.query<{ speaker_id: number; s: number }>(
    `select speaker_id, sum(voice_sec) as s from sy_recordings where status in ('pending_review', 'approved') group by speaker_id`,
  )).rows.map((r) => [r.speaker_id, r.s]));

  const top = `source_${o.supplier}`;
  const root = deliveryRoot(o.supplier, o.phase, o.dsDate);
  const items: PlanItem[] = [];
  type County = { region: RegionPy; dir: string; file: string; lines: string[]; name: string; area: string; durationSec: number; voiceSec: number; length: number; forced: number };
  const meta = new Map<number, County>();
  const speakerSheet: BatchExportPlan['speakerSheet'] = [];
  const seenSpeakers = new Set<number>();
  const facts: BatchExportPlan['facts'] = { badTranscripts: [], noArea: [], overQuota: [] };
  const issues: BatchExportPlan['issues'] = { badTranscripts: [], overQuota: [] };
  let skippedForced = 0;

  for (const r of rows) {
    if (o.onlyNew && r.exported_at) continue;
    if (r.forced && !o.includeForced) {
      skippedForced++;
      continue;
    }
    const a = r.server_analysis;
    // 文件实际长度：以入库时记录的时长为准，没有再看机检结果
    const actual = r.duration_sec ?? a?.durationSec ?? 0;
    const base = countyBase(r);
    const dir = `${root}/${countyRelDir(r)}`;

    // ---------- 文件名：sample 号首次导出时分配，之后固定 ----------
    let sampleNo = r.sample_no;
    const newSampleNo = sampleNo === null;
    if (sampleNo === null) {
      sampleNo = (maxSample.get(r.speaker_id) ?? 0) + 1;
      maxSample.set(r.speaker_id, sampleNo);
    }
    const audioId = `${base}_${r.sp_code}_sample${pad3(sampleNo)}`;
    const start = o.timing === 'file' ? 0 : r3(a?.voiceStartSec ?? 0);
    const end = o.timing === 'file' ? r3(actual) : r3(a?.voiceEndSec ?? actual);

    // 回填甲方模板：字段顺序按测试通过的样例（数据库 jsonb 会把键重新排序，所以这里显式按顺序写；模板里多出来的键接在后面）
    const tpl = (r.template ?? { audio_id: '', audio_path: '', duration: null, segments: [{}] }) as Record<string, unknown>;
    const seg0 = ((tpl.segments as Array<Record<string, unknown>> | undefined)?.[0] ?? {}) as Record<string, unknown>;
    const ex = (seg0.extra_info ?? {}) as Record<string, unknown>;
    const area = String(ex.area || r.area || '');
    const extra = withRest({
      language: ex.language || r.dialect,
      gender: r.gender,
      area,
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
      raw_transcript: r.text_dialect,
      // 正确方言文本（审核页可能改过）
      transcript: r.transcript,
      standardized_text: r.text_mandarin,
      speaker_id: o.speakerIdUpper ? r.sp_code.toUpperCase() : r.sp_code,
      extra_info: extra,
    }, seg0);
    const line = withRest({
      audio_id: audioId,
      audio_path: `audio/${audioId}.wav`,
      duration: r3(end - start),
      segments: [segment],
    }, tpl);

    if (!meta.has(r.region_id)) {
      meta.set(r.region_id, {
        region: r, dir, file: `${dir}/${metadataName(r, o.metaSuffix)}`, lines: [], name: `${r.province}${r.city}${r.county}`, area,
        durationSec: 0, voiceSec: 0, length: 0, forced: 0,
      });
      if (!area) facts.noArea.push(`${r.province}${r.city}${r.county}`);
    }
    const m = meta.get(r.region_id)!;
    m.lines.push(metadataLine(line));
    m.durationSec += actual;
    m.voiceSec += r.voice_sec;
    m.length += line.duration;
    if (r.forced) m.forced++;
    const lint = lintTranscript(r.transcript);
    if (hasTextErrors(lint)) {
      facts.badTranscripts.push(audioId);
      issues.badTranscripts.push({
        audioId, text: r.transcript, problems: [...new Set(lint.filter((x) => x.level === 'error').map((x) => x.message))],
        packageId: Number(r.package_id), workerName: r.worker_name ?? null,
      });
    }

    items.push({
      recordingId: r.id, sampleNo, newSampleNo, path: `${dir}/audio/${audioId}.wav`, storageKey: r.storage_key,
      bytes: r.bytes, voiceSec: r.voice_sec, durationSec: actual,
    });

    if (!seenSpeakers.has(r.speaker_id)) {
      seenSpeakers.add(r.speaker_id);
      speakerSheet.push(speakerSheetRow(r, o.speakerIdUpper));
      if ((speakerTotal.get(r.speaker_id) ?? 0) > SPEAKER_LIMIT_SEC) {
        facts.overQuota.push(`${r.province}${r.city}${r.county} ${r.sp_code}`);
        issues.overQuota.push({ place: `${r.city === r.province ? '' : r.city}${r.county}`, spCode: r.sp_code, workerName: r.worker_name ?? null, voiceSec: speakerTotal.get(r.speaker_id) ?? 0 });
      }
    }
  }

  // ---------- metadata 与三级 dataset_info ----------
  const counties = [...meta.values()];
  const texts: TextFile[] = [];
  for (const m of counties) {
    texts.push({ path: m.file, content: m.lines.join('\n') + '\n' });
    texts.push(countyInfoText(root, m.region, m.length, m.lines.length));
  }
  texts.push(...upperInfoTexts(root, counties.map((m) => ({ region: m.region, length: m.length, audioNumber: m.lines.length }))));

  return {
    top, root, items, texts,
    speakerSheet: o.speakerSheet ? speakerSheet : [],
    sheetPath: `${top}/其它文件/发音人信息.xlsx`,
    counties: counties.map((m) => ({
      name: m.name, dir: m.dir.slice(root.length + 1), area: m.area, audio: m.lines.length,
      durationSec: r3(m.durationSec), voiceSec: r3(m.voiceSec), length: r3(m.length), forced: m.forced,
    })),
    totals: {
      audio: items.length,
      durationSec: r3(items.reduce((s, i) => s + i.durationSec, 0)),
      voiceSec: r3(items.reduce((s, i) => s + i.voiceSec, 0)),
      bytes: items.reduce((s, i) => s + i.bytes, 0),
      forced: counties.reduce((s, m) => s + m.forced, 0),
      skippedForced,
      // 标注段总时长：metadata 里所有 segment 的 duration 之和（甲方日报“当日可交付量级”口径）
      segmentSec: r3(counties.reduce((s, m) => s + m.length, 0)),
    },
    recordingIds: items.map((i) => i.recordingId),
    facts,
    issues,
  };
}

/** 先按给定顺序放已知字段，再把模板里其余的字段（甲方以后可能加的）按原样接在后面 */
function withRest<T extends Record<string, unknown>>(ordered: T, template: Record<string, unknown>): T & Record<string, unknown> {
  const out: Record<string, unknown> = { ...ordered };
  for (const [k, v] of Object.entries(template)) if (!(k in out)) out[k] = v;
  return out as T & Record<string, unknown>;
}

/**
 * 给预览用的摘要。sampleTree = 第一条音频所在区县的完整路径示例：
 * 省/市/区县三级 dataset_info、metadata、第一条 wav，以及其它文件。
 */
export function summarizeBatchPlan(plan: BatchExportPlan) {
  const files = plan.texts.map((t) => t.path);
  if (plan.speakerSheet.length) files.push(plan.sheetPath);
  const sampleTree: string[] = [];
  const first = plan.items[0];
  if (first) {
    const countyDir = first.path.slice(0, first.path.lastIndexOf('/audio/'));
    sampleTree.push(...files.filter((p) => {
      const d = p.slice(0, p.lastIndexOf('/'));
      return d.startsWith(`${plan.root}/`) ? countyDir === d || countyDir.startsWith(`${d}/`) : true;
    }), first.path);
    sampleTree.sort();
  }
  return {
    top: plan.top, root: plan.root, totals: plan.totals, counties: plan.counties, files: files.sort(), sampleTree,
    sampleWav: plan.items.slice(0, 3).map((i) => i.path),
  };
}

// ====================================================================================
// 导出前自检（《交付格式》第 7 页 校验准则）
// ====================================================================================

export interface DeliveryCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/** 自检要用到的规划内容（交给测试时可以手工构造） */
export type CheckablePlan = Pick<BatchExportPlan, 'texts' | 'items'> & { facts?: BatchExportPlan['facts'] };

/** 浮点误差 + 3 位小数四舍五入的余量 */
const EPS = 0.0015;
const META_KEYS = ['audio_id', 'audio_path', 'duration', 'segments'];
const SEG_KEYS = ['segment_id', 'start_time', 'end_time', 'raw_transcript', 'transcript', 'standardized_text', 'speaker_id', 'extra_info'];
const EXTRA_KEYS = ['language', 'gender', 'area', 'age', '省级', '地级', '区/县级', '噪音场景'];
const INFO_KEYS = ['area', 'language', 'sample_rate', 'bit', 'length', 'audio_number'];
const MAX_ERRORS = 200;

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'));
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const has = (o: Record<string, unknown>, k: string) => k in o && o[k] !== null && o[k] !== undefined;

/**
 * 按校验准则检查规划好的文本和音频：
 *   1 每行合法 JSON；2 audio_path 对应的文件存在；3 duration、end_time 不超过音频实际长度；4 start_time < end_time；
 *   5 UTF-8 无 BOM；6 metadata 与 dataset_info 都存在、字段齐全。
 * 另外核对 duration = end_time - start_time、区县 dataset_info 与 metadata 条数和时长一致、每个音频都有 metadata 行。
 * 实际长度取 PlanItem.durationSec（recordings.duration_sec，没有时取 server_analysis.durationSec）。
 */
export async function validateDelivery(plan: CheckablePlan, store: Pick<BlobStore, 'exists'>): Promise<DeliveryCheck> {
  const errors: string[] = [];
  let dropped = 0;
  const err = (s: string) => (errors.length < MAX_ERRORS ? errors.push(s) : dropped++);
  const itemByPath = new Map(plan.items.map((i) => [i.path, i]));
  const referenced = new Set<string>();
  /** 区县目录 → metadata 汇总（条数、duration 之和） */
  const metaDirs = new Map<string, { n: number; len: number }>();
  const infoByDir = new Map<string, { length: number; audio_number: number }[]>();

  for (const t of plan.texts) {
    if (!t.path.endsWith('.jsonl')) continue;
    const name = baseOf(t.path);
    const dir = dirOf(t.path);
    const isInfo = name.endsWith('_dataset_info.jsonl');
    const isMeta = !isInfo && /_metadata(_[_a-z0-9]*)?\.jsonl$/.test(name);
    // 准则 5：UTF-8 无 BOM。JS 字符串里的孤立代理项写成 UTF-8 会变成乱码，往返一次能发现
    if (t.content.charCodeAt(0) === 0xfeff) err(`${t.path}：文件带 BOM（必须是无 BOM 的 UTF-8）`);
    if (Buffer.from(t.content, 'utf8').toString('utf8') !== t.content) err(`${t.path}：含有无法编码为 UTF-8 的字符`);
    const lines = (t.content.startsWith(BOM) ? t.content.slice(1) : t.content).split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (!lines.length) err(`${t.path}：文件是空的`);
    if (isInfo && lines.length > 1) err(`${t.path}：dataset_info 只能有一行，实际 ${lines.length} 行`);
    if (isMeta && !metaDirs.has(dir)) metaDirs.set(dir, { n: 0, len: 0 });

    for (const [i, raw] of lines.entries()) {
      const at = `${t.path} 第 ${i + 1} 行`;
      let obj: unknown;
      try {
        obj = JSON.parse(raw.replace(/\r$/, ''));
      } catch {
        err(`${at}：不是合法的 JSON`); // 准则 1
        continue;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        err(`${at}：不是 JSON 对象`);
        continue;
      }
      const o = obj as Record<string, unknown>;
      if (isInfo) {
        const miss = INFO_KEYS.filter((k) => !has(o, k));
        if (miss.length) err(`${at}：缺少字段 ${miss.join('、')}`);
        if (!isNum(o.length) || !isNum(o.audio_number) || !isNum(o.sample_rate) || !isNum(o.bit)) err(`${at}：length / audio_number / sample_rate / bit 必须是数字`);
        if (!infoByDir.has(dir)) infoByDir.set(dir, []);
        infoByDir.get(dir)!.push({ length: Number(o.length), audio_number: Number(o.audio_number) });
        continue;
      }
      if (!isMeta) continue;
      await checkMetaLine(o, dir, at, { err, itemByPath, referenced, store, agg: metaDirs.get(dir)! });
    }
  }

  // 准则 6：每个有 metadata 的区县目录都要有 dataset_info，且汇总一致
  for (const [dir, agg] of metaDirs) {
    const infos = infoByDir.get(dir);
    if (!infos?.length) {
      err(`${dir}：缺少区县 dataset_info 文件`);
      continue;
    }
    const info = infos[0];
    if (info.audio_number !== agg.n) err(`${dir}：dataset_info 的 audio_number=${info.audio_number}，metadata 实际 ${agg.n} 条`);
    if (Math.abs(info.length - agg.len) > 0.01) err(`${dir}：dataset_info 的 length=${info.length}，metadata 的 duration 合计 ${Math.round(agg.len * 1000) / 1000}`);
  }
  if (plan.items.length && !metaDirs.size) err('没有 metadata 文件');
  for (const it of plan.items) if (!referenced.has(it.path)) err(`${it.path}：音频没有对应的 metadata 行`);
  if (dropped) errors.push(`……另有 ${dropped} 条错误未列出`);

  const warnings: string[] = [];
  const f = plan.facts;
  if (f?.badTranscripts.length) warnings.push(`${f.badTranscripts.length} 条转写不符合规范（全半角标点、空格等），如：${f.badTranscripts.slice(0, 3).join('、')}`);
  if (f?.noArea.length) warnings.push(`${f.noArea.join('、')} 还没配置片区，extra_info.area 会是空的`);
  if (f?.overQuota.length) warnings.push(`发音人累计有效时长超过 2 小时：${f.overQuota.join('、')}`);
  return { ok: errors.length === 0, errors, warnings };
}

async function checkMetaLine(
  o: Record<string, unknown>,
  dir: string,
  at: string,
  c: {
    err: (s: string) => void;
    itemByPath: Map<string, PlanItem>;
    referenced: Set<string>;
    store: Pick<BlobStore, 'exists'>;
    agg: { n: number; len: number };
  },
) {
  const { err } = c;
  c.agg.n++;
  const miss = META_KEYS.filter((k) => !has(o, k));
  if (miss.length) err(`${at}：缺少字段 ${miss.join('、')}`);
  const seg = Array.isArray(o.segments) ? (o.segments[0] as Record<string, unknown> | undefined) : undefined;
  if (!seg || typeof seg !== 'object') {
    err(`${at}：segments 为空`);
    return;
  }
  const segMiss = SEG_KEYS.filter((k) => !has(seg, k));
  if (segMiss.length) err(`${at}：segments 缺少字段 ${segMiss.join('、')}`);
  for (const k of ['raw_transcript', 'transcript', 'standardized_text', 'speaker_id']) {
    if (has(seg, k) && (typeof seg[k] !== 'string' || !String(seg[k]).trim())) err(`${at}：${k} 不能为空`);
  }
  const ex = (seg.extra_info ?? {}) as Record<string, unknown>;
  // area 可以暂时为空（片区没配置算警告），但字段要在
  const exMiss = EXTRA_KEYS.filter((k) => (k === 'area' ? !(k in ex) : !has(ex, k) || ex[k] === ''));
  if (exMiss.length) err(`${at}：extra_info 缺少字段 ${exMiss.join('、')}`);

  const duration = o.duration;
  const start = seg.start_time;
  const end = seg.end_time;
  if (!isNum(duration) || !isNum(start) || !isNum(end)) {
    err(`${at}：duration / start_time / end_time 必须是数字`);
  } else {
    c.agg.len += duration;
    if (start < 0) err(`${at}：start_time 小于 0`);
    if (!(start < end)) err(`${at}：start_time（${start}）必须小于 end_time（${end}）`); // 准则 4
    if (Math.abs(duration - (end - start)) > EPS) err(`${at}：duration（${duration}）不等于 end_time - start_time（${Math.round((end - start) * 1000) / 1000}）`);
  }

  // 准则 2：audio_path 对应的文件存在
  if (typeof o.audio_path !== 'string' || !o.audio_path.startsWith('audio/')) {
    err(`${at}：audio_path 必须是 audio/xxx.wav`);
    return;
  }
  const full = `${dir}/${o.audio_path}`;
  const item = c.itemByPath.get(full);
  if (!item) {
    err(`${at}：audio_path 指向的音频 ${o.audio_path} 不在包里`);
    return;
  }
  c.referenced.add(full);
  if (!(await c.store.exists(item.storageKey))) {
    err(`${at}：音频文件丢失（${item.storageKey}）`);
    return;
  }
  // 准则 3：duration、end_time 不超过音频实际长度
  const actual = item.durationSec;
  if (!(actual > 0)) err(`${at}：不知道音频实际长度`);
  else {
    if (isNum(end) && end > actual + EPS) err(`${at}：end_time（${end}）超过音频实际长度（${Math.round(actual * 1000) / 1000}）`);
    if (isNum(duration) && duration > actual + EPS) err(`${at}：duration（${duration}）超过音频实际长度（${Math.round(actual * 1000) / 1000}）`);
  }
}
