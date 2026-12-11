/**
 * 批次导出 = 甲方交付格式（一步到位）。
 * 对照：《交付格式》目录与校验准则、测试通过的样例 Source_hangzhouchunke（test/fixtures 下只保留了样例的 jsonl，音频文件名由 metadata 推出）。
 */
import { randomUUID } from 'node:crypto';
import { audit } from '../src/audit';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeBatchOptions, planBatchExport, validateDelivery, type BatchExportOptions, type BatchExportPlan } from '../src/export/batchAudio';
import { countyBase, countyRelDir, datasetInfoTexts } from '../src/export/datasetInfo';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;

const BOM = String.fromCharCode(0xfeff);
const SAMPLE_ROOT = path.join(__dirname, 'fixtures', 'Source_hangzhouchunke');

/** 样例里的全部文件（相对 Source_hangzhouchunke 的上级），wav 由 metadata 的 audio_path 推出 */
function sampleFiles() {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = path.join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(path.relative(path.dirname(SAMPLE_ROOT), p).split(path.sep).join('/'));
    }
  };
  walk(SAMPLE_ROOT);
  const wavs: string[] = [];
  for (const f of out.filter((x) => x.includes('_metadata'))) {
    for (const l of jsonl(readFileSync(path.join(path.dirname(SAMPLE_ROOT), f), 'utf8'))) wavs.push(`${f.slice(0, f.lastIndexOf('/'))}/${l.audio_path}`);
  }
  return [...out, ...wavs].sort();
}
const jsonl = (s: string) => (s.startsWith(BOM) ? s.slice(1) : s).split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

/** 样例的区县：拼音 → 中文（样例 extra_info 里只有中文，拼音取目录名） */
const SAMPLE_COUNTIES = [
  { city: '恩施土家族苗族自治州', city_py: 'enshitujiazumiaozuzizhizhou', county: '巴东县', county_py: 'badongxian' },
  { city: '十堰市', city_py: 'shiyan', county: '竹溪县', county_py: 'zhuxixian' },
  { city: '宜昌市', city_py: 'yichang', county: '五峰土家族自治县', county_py: 'wufengtujiazuzizhixian' },
  { city: '宜昌市', city_py: 'yichang', county: '兴山县', county_py: 'xingshanxian' },
  { city: '宜昌市', city_py: 'yichang', county: '宜都市', county_py: 'yidushi' },
];

interface FixtureLine { raw: string; transcript: string; mandarin: string; sec: number; voiceStart?: number; voiceEnd?: number; noise?: string }

/** 直接写库造一个批次：一个区县一个审核通过的任务包、一个发音人，每句一条录音（音频是占位字节，自检只看存在与否） */
async function seedBatch(name: string, phase: string, counties: Array<{
  dialect?: string; dialect_py?: string; area: string; province: string; province_py: string; city: string; city_py: string; county: string; county_py: string;
  spk: string; gender: 'male' | 'female'; age: number; lines: FixtureLine[];
}>) {
  const batchId = (await s.db.query<{ id: number }>(`insert into sy_batches(name, phase, package_size, status) values ($1, $2, 20, 'published') returning id`, [name, phase])).rows[0].id;
  const recIds: Record<string, string[]> = {};
  for (const c of counties) {
    const regionId = (await s.db.query<{ id: number }>(
      `insert into sy_regions(dialect, dialect_py, area, province, province_py, city, city_py, county, county_py) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [c.dialect ?? '西南官话', c.dialect_py ?? 'xinanguanhua', c.area, c.province, c.province_py, c.city, c.city_py, c.county, c.county_py],
    )).rows[0].id;
    const pkgId = (await s.db.query<{ id: number }>(
      `insert into sy_packages(batch_id, region_id, seq, size, status, published) values ($1, $2, 1, $3, 'approved', true) returning id`, [batchId, regionId, c.lines.length],
    )).rows[0].id;
    const spkId = (await s.db.query<{ id: number }>(
      `insert into sy_speakers(region_id, code, name_abbr, gender, age, native_province, native_city, native_county, residence, long_term_local, occupation,
                            parents_local, preschool_dialect, other_dialects, literate, consent_version, consent_at)
       values ($1, $2, 'ZXM', $3, $4, $5, $6, $7, '城关', true, '农民', true, true, false, true, 'v1', now()) returning id`,
      [regionId, c.spk, c.gender, c.age, c.province, c.city, c.county],
    )).rows[0].id;
    recIds[c.county] = [];
    for (const [i, l] of c.lines.entries()) {
      // 甲方模板（与真实需求包同结构：时间戳、音频名空着，transcript 先填原文）
      const template = {
        audio_id: '', audio_path: '', duration: null,
        segments: [{
          segment_id: null, start_time: null, end_time: null, raw_transcript: l.raw, transcript: l.raw, standardized_text: l.mandarin,
          extra_info: { language: c.dialect ?? '西南官话', gender: '', area: '', age: null, 省级: c.province, 地级: c.city || c.province, '区/县级': c.county, 噪音场景: '' },
        }],
      };
      const sid = (await s.db.query<{ id: number }>(
        `insert into sy_sentences(region_id, seq, text_dialect, text_mandarin, status, batch_id, package_id, line_no, template) values ($1, $2, $3, $4, 'done', $5, $6, $7, $8) returning id`,
        [regionId, 1000 * batchId + i + 1, l.raw, l.mandarin, batchId, pkgId, i + 1, JSON.stringify(template)],
      )).rows[0].id;
      const id = randomUUID();
      const key = `recordings/${regionId}/${id}.wav`;
      const bytes = Buffer.from(`RIFF-fake-${id}`);
      await s.store.put(key, bytes);
      const vs = l.voiceStart ?? 0.3;
      const ve = l.voiceEnd ?? Math.max(vs + 0.1, l.sec - 0.2);
      const analysis = { durationSec: l.sec, voiceStartSec: vs, voiceEndSec: ve, voiceSec: ve - vs, issues: [] };
      await s.db.query(
        `insert into sy_recordings(id, sentence_id, speaker_id, region_id, recorder_id, storage_key, sha256, bytes, duration_sec, voice_sec, transcript, noise_scene,
                                status, client_analysis, server_analysis, device, client_created_at, package_id, created_at)
         values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, $11, 'approved', '{}', $12, '{}', now(), $13, ts_add(now(), $14))`,
        [id, sid, spkId, regionId, key, randomUUID(), bytes.length, l.sec, ve - vs, l.transcript, l.noise ?? '无', JSON.stringify(analysis), pkgId, i],
      );
      await s.db.query('update sy_sentences set recording_id = $1 where id = $2', [id, sid]);
      recIds[c.county].push(id);
    }
  }
  return { batchId, recIds };
}

const opts = (raw: Record<string, unknown>, phase = '试录'): BatchExportOptions => {
  const o = normalizeBatchOptions(raw, phase);
  if ('error' in o) throw new Error(o.error);
  return o.options;
};
const textOf = (plan: BatchExportPlan, suffix: string) => plan.texts.find((t) => t.path.endsWith(suffix))!;

async function exportZip(batchId: number, body: object) {
  const r = await admin.post(`/api/batches/${batchId}/export`, body);
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  for (let i = 0; i < 200; i++) {
    const st = (await admin.get(`/api/exports/${r.body.id}`)).body;
    if (st.status === 'done') break;
    if (st.status === 'failed') throw new Error(st.error);
    await new Promise((x) => setTimeout(x, 50));
  }
  return new AdmZip(Buffer.from(await (await admin.raw(`/api/exports/${r.body.id}/download`)).arrayBuffer()));
}

/** 递归取 key 顺序（数组取第一个元素） */
function keyShape(v: unknown): unknown {
  if (Array.isArray(v)) return [keyShape(v[0])];
  if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => [k, keyShape(x)]);
  return typeof v;
}

const DUP_MARK = '（重复）';
/** 样例里甲方原文重复的行：`{区县前缀}#{行下标}` */
const dupLines = new Set<string>();
let sampleBatch = 0;
let sampleRecs: Record<string, string[]> = {};
let muniBatch = 0;
let muniRecs: Record<string, string[]> = {};

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');

  // 批次一：按样例的 5 个区县、100 条录音原样造（文本、发音人、性别年龄、时长都取自样例）
  const counties = SAMPLE_COUNTIES.map((c) => {
    const base = `hubei_${c.city_py}_${c.county_py}`;
    const file = path.join(SAMPLE_ROOT, '试录', 'ds_20261124', 'xinanguanhua', 'hubei', c.city_py, c.county_py, `${base}_metadata_train.jsonl`);
    const rows = jsonl(readFileSync(file, 'utf8'));
    const seg0 = rows[0].segments[0];
    return {
      area: seg0.extra_info.area, province: '湖北省', province_py: 'hubei', ...c,
      spk: seg0.speaker_id, gender: seg0.extra_info.gender, age: seg0.extra_info.age,
      lines: rows.map((r: any, i: number) => {
        let raw = r.segments[0].raw_transcript as string;
        // 样例五峰县第 2、3 行甲方原文重复；我们的句子表同区县原文唯一（导入时去重），造数据时给重复的那句加标记，对照时跳过这一个字段
        if (rows.slice(0, i).some((x: any) => x.segments[0].raw_transcript === raw)) {
          raw += DUP_MARK;
          dupLines.add(`${base}#${i}`);
        }
        return { raw, transcript: r.segments[0].transcript, mandarin: r.segments[0].standardized_text, sec: r.duration };
      }),
    };
  });
  ({ batchId: sampleBatch, recIds: sampleRecs } = await seedBatch('试录-样例对照', '试录', counties));

  // 批次二：直辖市（没有市这一级）、片区没配置、阶段“正式”
  ({ batchId: muniBatch, recIds: muniRecs } = await seedBatch('正式-直辖市', '正式', [{
    area: '', province: '重庆市', province_py: 'chongqing', city: '', city_py: '', county: '万州区', county_py: 'wanzhouqu',
    spk: 'spk001', gender: 'male', age: 50,
    lines: [
      { raw: '万州第一句。', transcript: '万州第一句。', mandarin: '万州第一句普通话。', sec: 6.4, voiceStart: 0.512, voiceEnd: 5.9 },
      { raw: '万州第二句。', transcript: '万州第二句。', mandarin: '万州第二句普通话。', sec: 8.25, voiceStart: 0.25, voiceEnd: 8.0, noise: '有噪音' },
    ],
  }]));
}, 60_000);
afterAll(async () => { await s.close(); });

describe('目录与文件名', () => {
  it('省/市/区县：source_{供应商}/{阶段}/ds_{日期}/{方言}/{省}/{市}/{区县}，三级 dataset_info', async () => {
    const plan = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'hangzhouchunke', dsDate: '20261124' }));
    const R = 'source_hangzhouchunke/试录/ds_20261124/xinanguanhua/hubei';
    expect(plan.root).toBe('source_hangzhouchunke/试录/ds_20261124');
    expect(plan.items[0].path).toBe(`${R}/enshitujiazumiaozuzizhizhou/badongxian/audio/hubei_enshitujiazumiaozuzizhizhou_badongxian_spk002_sample001.wav`);
    const paths = plan.texts.map((t) => t.path);
    expect(paths).toContain(`${R}/enshitujiazumiaozuzizhizhou/badongxian/hubei_enshitujiazumiaozuzizhizhou_badongxian_metadata.jsonl`);
    expect(paths).toContain(`${R}/enshitujiazumiaozuzizhizhou/badongxian/hubei_enshitujiazumiaozuzizhizhou_badongxian_dataset_info.jsonl`);
    expect(paths).toContain(`${R}/yichang/hubei_yichang_dataset_info.jsonl`);
    expect(paths).toContain(`${R}/hubei_dataset_info.jsonl`);
    // 交付包不带内部数据；发音人信息表默认也不带
    expect(paths.some((x) => x.includes('其它文件'))).toBe(false);
    // 后缀 _train 可选
    const train = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'hangzhouchunke', dsDate: '20261124', metaSuffix: '_train' }));
    expect(train.texts.filter((t) => t.path.endsWith('_metadata_train.jsonl'))).toHaveLength(5);
  });

  it('直辖市没有市这一级；阶段默认取批次阶段；日期默认北京时间今天', async () => {
    const o = opts({ supplier: 'abc123' }, '正式');
    expect(o.phase).toBe('正式');
    expect(o.dsDate).toBe(new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, ''));
    const plan = await planBatchExport(s.db, muniBatch, { ...o, dsDate: '20261201' });
    const R = 'source_abc123/正式/ds_20261201/xinanguanhua/chongqing';
    expect(plan.items.map((i) => i.path)).toEqual([
      `${R}/wanzhouqu/audio/chongqing_wanzhouqu_spk001_sample001.wav`,
      `${R}/wanzhouqu/audio/chongqing_wanzhouqu_spk001_sample002.wav`,
    ]);
    expect(plan.texts.filter((t) => t.path.endsWith('.jsonl')).map((t) => t.path).sort()).toEqual([
      `${R}/chongqing_dataset_info.jsonl`,
      `${R}/wanzhouqu/chongqing_wanzhouqu_dataset_info.jsonl`,
      `${R}/wanzhouqu/chongqing_wanzhouqu_metadata.jsonl`,
    ]);
    const line = JSON.parse(textOf(plan, '_metadata.jsonl').content.split('\n')[0]);
    expect(line.segments[0].extra_info).toMatchObject({ 省级: '重庆市', 地级: '重庆市', '区/县级': '万州区' });
  });

  it('选项校验：供应商必填且只能小写字母数字；阶段、日期、后缀格式', () => {
    expect(normalizeBatchOptions({}, '试录')).toHaveProperty('error');
    expect(normalizeBatchOptions({ supplier: 'HangZhou' }, '试录')).toHaveProperty('error');
    expect(normalizeBatchOptions({ supplier: 'a', phase: '验收' }, '试录')).toHaveProperty('error');
    expect(normalizeBatchOptions({ supplier: 'a', dsDate: '2026-12-01' }, '试录')).toHaveProperty('error');
    expect(normalizeBatchOptions({ supplier: 'a', metaSuffix: '-train' }, '试录')).toHaveProperty('error');
    // 默认值：与测试通过的样例一致
    expect(opts({ supplier: 'a' })).toMatchObject({ timing: 'file', speakerIdUpper: false, metaSuffix: '', speakerSheet: false, onlyNew: true, reviewedOnly: true, includeForced: true, phase: '试录' });
    expect(opts({ supplier: 'a', onlyNew: 'false', speakerIdUpper: 'true', speakerSheet: 'true' })).toMatchObject({ onlyNew: false, speakerIdUpper: true, speakerSheet: true });
  });

  it('datasetInfo 公共函数：路径规则', () => {
    const city = { dialect_py: 'wuyu', province_py: 'zhejiang', city_py: 'hangzhou', county_py: 'xihuqu' };
    const muni = { dialect_py: 'wuyu', province_py: 'shanghai', city_py: '', county_py: 'qingpuqu' };
    expect(countyBase(city)).toBe('zhejiang_hangzhou_xihuqu');
    expect(countyRelDir(muni)).toBe('wuyu/shanghai/qingpuqu');
    const texts = datasetInfoTexts('R', [{ region: city, length: 10, audioNumber: 2 }, { region: muni, length: 5.5, audioNumber: 1 }]);
    expect(texts.map((t) => t.path)).toEqual([
      'R/wuyu/zhejiang/hangzhou/xihuqu/zhejiang_hangzhou_xihuqu_dataset_info.jsonl',
      'R/wuyu/shanghai/qingpuqu/shanghai_qingpuqu_dataset_info.jsonl',
      'R/wuyu/zhejiang/hangzhou/zhejiang_hangzhou_dataset_info.jsonl',
      'R/wuyu/zhejiang/zhejiang_dataset_info.jsonl',
      'R/wuyu/shanghai/shanghai_dataset_info.jsonl',
    ]);
  });
});

describe('dataset_info 三级汇总', () => {
  it('length = 下属音频 duration 之和、audio_number = 条数；sample_rate 写实际 16k', async () => {
    const plan = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'hangzhouchunke', dsDate: '20261124' }));
    const info = (suffix: string) => JSON.parse(textOf(plan, suffix).content);
    const sum = (file: string) => jsonl(textOf(plan, file).content).reduce((a, l) => a + l.duration, 0);
    const wf = info('hubei_yichang_wufengtujiazuzizhixian_dataset_info.jsonl');
    expect(wf).toEqual({ area: 'hubei_yichang_wufengtujiazuzizhixian', language: 'xinanguanhua', sample_rate: 16000, bit: 16, length: expect.any(Number), audio_number: 20 });
    expect(wf.length).toBeCloseTo(sum('hubei_yichang_wufengtujiazuzizhixian_metadata.jsonl'), 3);
    const yc = info('/yichang/hubei_yichang_dataset_info.jsonl');
    expect(yc.audio_number).toBe(60);
    expect(yc.length).toBeCloseTo(['wufengtujiazuzizhixian', 'xingshanxian', 'yidushi'].reduce((a, k) => a + sum(`hubei_yichang_${k}_metadata.jsonl`), 0), 3);
    const hb = info('/hubei/hubei_dataset_info.jsonl');
    expect(hb).toMatchObject({ area: 'hubei', audio_number: 100 });
    // 样例里同样的音频时长，汇总值应与样例一致。样例自己的 length 和它 metadata 的 duration 合计有 ≤0.005 的出入
    // （样例大概按未四舍五入的 wav 时长加总），我们按 metadata 的 duration 加总，保证文件之间自洽
    expect(Math.abs(yc.length - 775.643)).toBeLessThan(0.01);
    expect(Math.abs(hb.length - 1232.078)).toBeLessThan(0.01);
    // 每个 dataset_info 文件只有一行
    for (const t of plan.texts.filter((x) => x.path.endsWith('_dataset_info.jsonl'))) expect(t.content.trim().split('\n')).toHaveLength(1);
  });
});

describe('metadata 字段', () => {
  it('字段齐全、顺序与样例一致；transcript 用改过之后的正确方言文本；时间写 3 位小数', async () => {
    const id = sampleRecs['竹溪县'][0];
    await s.db.query(`update sy_recordings set transcript = '审核改过的方言文本。' where id = $1`, [id]);
    const plan = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'hangzhouchunke', dsDate: '20261124' }));
    const raw = textOf(plan, 'hubei_shiyan_zhuxixian_metadata.jsonl').content.split('\n')[0];
    const line = JSON.parse(raw);
    expect(Object.keys(line)).toEqual(['audio_id', 'audio_path', 'duration', 'segments']);
    expect(Object.keys(line.segments[0])).toEqual(['segment_id', 'start_time', 'end_time', 'raw_transcript', 'transcript', 'standardized_text', 'speaker_id', 'extra_info']);
    expect(Object.keys(line.segments[0].extra_info)).toEqual(['language', 'gender', 'area', 'age', '省级', '地级', '区/县级', '噪音场景']);
    expect(line.segments[0]).toMatchObject({
      raw_transcript: '明儿你来时，把剪刀带上。', transcript: '审核改过的方言文本。', standardized_text: '明天你来时，把剪刀带上。', speaker_id: 'spk001',
      extra_info: { language: '西南官话', gender: 'female', area: '湖广片', age: 22, 省级: '湖北省', 地级: '十堰市', '区/县级': '竹溪县', 噪音场景: '无' },
    });
    expect(line).not.toHaveProperty('conversation_id');
    expect(line.segments[0]).not.toHaveProperty('standardized_text_modify');
    expect(raw).toContain('"start_time":0.000,');
    // speaker_id 大写可选
    const up = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'hangzhouchunke', speakerIdUpper: true }));
    expect(JSON.parse(textOf(up, 'hubei_shiyan_zhuxixian_metadata.jsonl').content.split('\n')[0]).segments[0].speaker_id).toBe('SPK001');
    await s.db.query(`update sy_recordings set transcript = '明儿你来滴时侯，把剪刀带抖。' where id = $1`, [id]);
  });

  it('timing：file = 0～文件时长；voice = 有效发声段起止，duration = end - start；噪音场景按配置', async () => {
    const file = await planBatchExport(s.db, muniBatch, opts({ supplier: 'a' }, '正式'));
    const f = jsonl(textOf(file, '_metadata.jsonl').content);
    expect(f.map((l) => [l.duration, l.segments[0].start_time, l.segments[0].end_time])).toEqual([[6.4, 0, 6.4], [8.25, 0, 8.25]]);
    const voice = await planBatchExport(s.db, muniBatch, opts({ supplier: 'a', timing: 'voice', noisyLabel: '室内嘈杂' }, '正式'));
    const v = jsonl(textOf(voice, '_metadata.jsonl').content);
    expect(v.map((l) => [l.duration, l.segments[0].start_time, l.segments[0].end_time])).toEqual([[5.388, 0.512, 5.9], [7.75, 0.25, 8]]);
    expect(v[1].segments[0].extra_info['噪音场景']).toBe('室内嘈杂');
    // dataset_info 的 length 跟着口径走
    expect(JSON.parse(textOf(voice, 'chongqing_wanzhouqu_dataset_info.jsonl').content).length).toBeCloseTo(5.388 + 7.75, 3);
    expect((await validateDelivery(voice, s.store)).errors).toEqual([]);
  });
});

describe('导出前自检（校验准则）', () => {
  const clone = (p: BatchExportPlan): BatchExportPlan => JSON.parse(JSON.stringify(p));
  /** 改某个 metadata 文件第一行 */
  const editFirst = (p: BatchExportPlan, fn: (l: any) => void) => {
    const t = p.texts.find((x) => x.path.endsWith('_metadata.jsonl'))!;
    const lines = t.content.split('\n');
    const l = JSON.parse(lines[0]);
    fn(l);
    lines[0] = JSON.stringify(l);
    t.content = lines.join('\n');
  };
  let good: BatchExportPlan;
  beforeAll(async () => {
    good = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'hangzhouchunke', dsDate: '20261124' }));
  });

  it('正常的规划没有错误', async () => {
    const c = await validateDelivery(good, s.store);
    expect(c.errors).toEqual([]);
    expect(c.ok).toBe(true);
  });

  it('缺文件：音频不在存储里', async () => {
    const store = { exists: async (k: string) => k !== good.items[0].storageKey };
    const c = await validateDelivery(good, store);
    expect(c.ok).toBe(false);
    expect(c.errors.join('\n')).toContain('音频文件丢失');
  });

  it('audio_path 指向包里没有的音频；音频没有 metadata 行', async () => {
    const p = clone(good);
    editFirst(p, (l) => { l.audio_path = 'audio/nope.wav'; });
    const e = (await validateDelivery(p, s.store)).errors.join('\n');
    expect(e).toContain('不在包里');
    expect(e).toContain('音频没有对应的 metadata 行');
  });

  it('start_time ≥ end_time；duration ≠ end - start', async () => {
    const p = clone(good);
    editFirst(p, (l) => { l.segments[0].start_time = l.segments[0].end_time; });
    const e = (await validateDelivery(p, s.store)).errors.join('\n');
    expect(e).toContain('必须小于 end_time');
    expect(e).toContain('不等于 end_time - start_time');
  });

  it('duration、end_time 超过音频实际长度', async () => {
    const p = clone(good);
    p.items[0].durationSec -= 0.5;
    const e = (await validateDelivery(p, s.store)).errors.join('\n');
    expect(e).toContain('end_time');
    expect(e).toContain('duration');
    expect(e).toContain('超过音频实际长度');
  });

  it('BOM、非法 JSON、非 UTF-8 字符', async () => {
    const p = clone(good);
    const meta = p.texts.find((x) => x.path.endsWith('_metadata.jsonl'))!;
    meta.content = BOM + meta.content + '{not json\n';
    const info = p.texts.find((x) => x.path.endsWith('_dataset_info.jsonl'))!;
    info.content = info.content.replace('xinanguanhua', 'xinan\uD800guanhua');
    const e = (await validateDelivery(p, s.store)).errors.join('\n');
    expect(e).toContain('带 BOM');
    expect(e).toContain('不是合法的 JSON');
    expect(e).toContain('无法编码为 UTF-8');
  });

  it('字段不齐；dataset_info 缺失、多行、汇总不一致', async () => {
    const p = clone(good);
    editFirst(p, (l) => { delete l.segments[0].extra_info.gender; delete l.segments[0].speaker_id; });
    const countyInfo = p.texts.findIndex((x) => x.path.endsWith('hubei_shiyan_zhuxixian_dataset_info.jsonl'));
    p.texts.splice(countyInfo, 1);
    const bd = p.texts.find((x) => x.path.endsWith('badongxian_dataset_info.jsonl'))!;
    bd.content = bd.content.replace('"audio_number":20', '"audio_number":19') + bd.content;
    const prov = p.texts.find((x) => x.path.endsWith('/hubei_dataset_info.jsonl'))!;
    prov.content = '{"area":"hubei","language":"xinanguanhua"}\n';
    const e = (await validateDelivery(p, s.store)).errors.join('\n');
    expect(e).toContain('extra_info 缺少字段 gender');
    expect(e).toContain('segments 缺少字段 speaker_id');
    expect(e).toContain('hubei/shiyan/zhuxixian：缺少区县 dataset_info 文件');
    expect(e).toContain('缺少区县 dataset_info 文件');
    expect(e).toContain('dataset_info 只能有一行');
    expect(e).toContain('audio_number=19');
    expect(e).toContain('缺少字段 sample_rate、bit、length、audio_number');
  });

  it('警告：转写不规范、片区没配置、发音人超过 2 小时', async () => {
    const [a, b] = muniRecs['万州区'];
    await s.db.query(`update sy_recordings set transcript = '万州,第一句' where id = $1`, [a]);
    await s.db.query(`update sy_recordings set voice_sec = 7300 where id = $1`, [b]);
    const plan = await planBatchExport(s.db, muniBatch, opts({ supplier: 'a' }, '正式'));
    const c = await validateDelivery(plan, s.store);
    expect(c.errors).toEqual([]);
    expect(c.warnings.join('\n')).toContain('1 条转写不符合规范');
    expect(c.warnings.join('\n')).toContain('重庆市万州区 还没配置片区');
    expect(c.warnings.join('\n')).toContain('超过 2 小时：重庆市万州区 spk001');
    await s.db.query(`update sy_recordings set transcript = '万州第一句。' where id = $1`, [a]);
    await s.db.query(`update sy_recordings set voice_sec = 5 where id = $1`, [b]);
  });

  it('接口：预览返回自检结果和目录示例；有错误时 POST 导出返回 400 带错误列表', async () => {
    const pre = (await admin.get(`/api/batches/${muniBatch}/export/preview?supplier=hangzhouchunke&dsDate=20261201`)).body;
    expect(pre.check).toMatchObject({ ok: true, errors: [] });
    expect(pre.options).toMatchObject({ phase: '正式', timing: 'file', speakerIdUpper: false });
    expect(pre.sampleTree).toEqual([
      'source_hangzhouchunke/正式/ds_20261201/xinanguanhua/chongqing/chongqing_dataset_info.jsonl',
      'source_hangzhouchunke/正式/ds_20261201/xinanguanhua/chongqing/wanzhouqu/audio/chongqing_wanzhouqu_spk001_sample001.wav',
      'source_hangzhouchunke/正式/ds_20261201/xinanguanhua/chongqing/wanzhouqu/chongqing_wanzhouqu_dataset_info.jsonl',
      'source_hangzhouchunke/正式/ds_20261201/xinanguanhua/chongqing/wanzhouqu/chongqing_wanzhouqu_metadata.jsonl',
    ]);
    expect((await admin.get(`/api/batches/${muniBatch}/export/preview?supplier=Bad`)).status).toBe(400);

    // 造一个错误：删掉一条录音文件
    const key = (await s.db.query<{ storage_key: string }>('select storage_key from sy_recordings where id = $1', [muniRecs['万州区'][0]])).rows[0].storage_key;
    const f = await s.store.get(key);
    const chunks: Buffer[] = [];
    for await (const c of f!.stream) chunks.push(c as Buffer);
    await s.store.delete(key);
    const bad = (await admin.get(`/api/batches/${muniBatch}/export/preview?supplier=hangzhouchunke`)).body;
    expect(bad.check.ok).toBe(false);
    const r = await admin.post(`/api/batches/${muniBatch}/export`, { supplier: 'hangzhouchunke' });
    expect(r.status).toBe(400);
    expect(r.body.errors.join('\n')).toContain('音频文件丢失');
    expect((await s.db.query<{ n: number }>('select count(*) as n from sy_recordings where sample_no is not null and id in (select value from json_each($1))', [muniRecs['万州区']])).rows[0].n).toBe(0);
    await s.store.put(key, Buffer.concat(chunks));
  });

  it('默认不带其它文件；勾了发音人信息表也只带这一张表，拾音明细从不进交付包', async () => {
    const zip = await exportZip(muniBatch, { supplier: 'hangzhouchunke', onlyNew: false });
    expect(zip.getEntries().some((e) => e.entryName.includes('其它文件'))).toBe(false);
    const withSheet = await exportZip(muniBatch, { supplier: 'hangzhouchunke', speakerSheet: true, onlyNew: false });
    expect(withSheet.getEntries().map((e) => e.entryName).filter((n) => n.includes('其它文件'))).toEqual(['source_hangzhouchunke/其它文件/发音人信息.xlsx']);
    expect(zip.getEntries().filter((e) => e.entryName.endsWith('.wav'))).toHaveLength(2);
  });
});

describe('与测试通过的样例逐项对照', () => {
  it('生成导出、解压，目录层级、文件名、字段（含 key 顺序）与 Source_hangzhouchunke 一致（_train 除外）', async () => {
    const zip = await exportZip(sampleBatch, { supplier: 'hangzhouchunke', dsDate: '20261124', phase: '试录' });
    const ours = zip.getEntries().map((e) => e.entryName).filter((n) => !n.includes('/其它文件/')).sort();
    // 样例根目录写成了 Source_（大写 S），《交付格式》文档写 source_；比较时按文档统一成小写
    const sample = sampleFiles().map((p) => p.replace(/^Source_/, 'source_').replace('_metadata_train.jsonl', '_metadata.jsonl')).sort();
    expect(ours).toEqual(sample);
    // 其它文件
    expect(zip.getEntries().map((e) => e.entryName).filter((n) => n.includes('/其它文件/')).sort())
      .toEqual([]);

    for (const p of sample.filter((x) => x.endsWith('.jsonl'))) {
      const samplePath = path.join(path.dirname(SAMPLE_ROOT), p.replace(/^source_/, 'Source_').replace('_metadata.jsonl', '_metadata_train.jsonl'));
      const want = jsonl(readFileSync(samplePath, 'utf8'));
      const buf = zip.getEntry(p)!.getData();
      expect(buf[0]).not.toBe(0xef); // 无 BOM
      const got = jsonl(buf.toString('utf8'));
      expect(got).toHaveLength(want.length);
      for (const [i, g] of got.entries()) {
        const w = want[i];
        // key 顺序（递归）一致
        expect(keyShape(g)).toEqual(keyShape(w));
        if (p.endsWith('_dataset_info.jsonl')) {
          // 样例是旧测试数据 44100；我们按实际 16k 写
          expect({ ...g, sample_rate: 0, length: 0 }).toEqual({ ...w, sample_rate: 0, length: 0 });
          expect(g.sample_rate).toBe(16000);
          expect(Math.abs(g.length - w.length)).toBeLessThan(0.01); // 样例 length 与其 metadata 合计本身有 ≤0.005 出入，见上
          continue;
        }
        // metadata：除 segment_id 外逐字段相等（样例的 segment_id 在文件内递增，我们按《交付格式》一条音频一段写 1）
        expect(g.segments[0].segment_id).toBe(1);
        const base = path.basename(p).replace('_metadata.jsonl', '');
        if (dupLines.has(`${base}#${i}`)) {
          expect(g.segments[0].raw_transcript).toBe(w.segments[0].raw_transcript + DUP_MARK);
          g.segments[0].raw_transcript = w.segments[0].raw_transcript;
        }
        expect({ ...g, segments: [{ ...g.segments[0], segment_id: 0 }] }).toEqual({ ...w, segments: [{ ...w.segments[0], segment_id: 0 }] });
      }
    }
  });
});

describe('推送范围：按区县选任务包', () => {
  it('pushable 列出每个任务包可推送条数和时长；packageIds 只导出选中的任务包', async () => {
    const p = (await admin.get(`/api/batches/${sampleBatch}/export/pushable?onlyNew=false`)).body.packages as Array<{ id: number; regionId: number; audio: number; durationSec: number; pushedSec: number }>;
    expect(p).toHaveLength(SAMPLE_COUNTIES.length);
    const total = Object.values(sampleRecs).reduce((a, l) => a + l.length, 0);
    expect(p.reduce((a, x) => a + x.audio, 0)).toBe(total);
    expect(p.every((x) => x.durationSec > 0 && x.pushedSec === 0)).toBe(true);
    // 只选第一个任务包
    const one = p[0];
    const plan = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'chunke', onlyNew: false, packageIds: [one.id] }));
    expect(plan.items).toHaveLength(one.audio);
    expect(plan.counties).toHaveLength(1);
    const pre = (await admin.get(`/api/batches/${sampleBatch}/export/preview?supplier=chunke&onlyNew=false&packageIds=${one.id},${p[1].id}`)).body;
    expect(pre.totals.audio).toBe(one.audio + p[1].audio);
    // 只要审核通过：把一个包改成待审核，可推送变 0
    await s.db.query(`update sy_packages set status = 'submitted' where id = $1`, [one.id]);
    try {
      const p2 = (await admin.get(`/api/batches/${sampleBatch}/export/pushable?onlyNew=false`)).body.packages as Array<{ id: number; audio: number }>;
      expect(p2.find((x) => x.id === one.id)!.audio).toBe(0);
      const p3 = (await admin.get(`/api/batches/${sampleBatch}/export/pushable?onlyNew=false&reviewedOnly=false`)).body.packages as Array<{ id: number; audio: number }>;
      expect(p3.find((x) => x.id === one.id)!.audio).toBe(one.audio);
    } finally {
      await s.db.query(`update sy_packages set status = 'approved' where id = $1`, [one.id]);
    }
  });
});

describe('甲方退回（按句）', () => {
  it('按音频文件名 / 方言文本匹配；退回后录音作废、句子进新任务包、记台账', async () => {
    const county = SAMPLE_COUNTIES[0].county;
    const recId = sampleRecs[county][0];
    const row = (await s.db.query<{ text_dialect: string; package_id: number; size: number }>(
      `select s.text_dialect, s.package_id, k.size from sy_sentences s join sy_packages k on k.id = s.package_id where s.recording_id = $1`, [recId],
    )).rows[0];
    expect(row).toBeTruthy();
    // 按方言文本匹配，拿到音频编号；再用带路径和 .wav 的文件名匹配
    const m1 = (await admin.post(`/api/batches/${sampleBatch}/client-reject/match`, { text: `${row.text_dialect}\n不存在的一行` })).body;
    const hit = m1.matched.find((x: { recordingId: string }) => x.recordingId === recId);
    expect(hit, JSON.stringify(m1)).toBeTruthy();
    expect(m1.unmatched).toEqual([{ line: '不存在的一行', reason: expect.stringContaining('找不到') }]);
    // 手动选择：区县 → 任务包汇总，再取包里的录音
    const tree = (await admin.get(`/api/batches/${sampleBatch}/client-reject/delivered`)).body;
    const tp = tree.regions.flatMap((g: { packages: Array<{ packageId: number; count: number }> }) => g.packages).find((p: { packageId: number }) => p.packageId === row.package_id);
    expect(tp.count).toBeGreaterThan(0);
    const inPkg = (await admin.get(`/api/batches/${sampleBatch}/client-reject/delivered?packageId=${row.package_id}`)).body.recordings;
    expect(inPkg).toHaveLength(tp.count);
    expect(inPkg.some((x: { recordingId: string }) => x.recordingId === recId)).toBe(true);
    const m2 = (await admin.post(`/api/batches/${sampleBatch}/client-reject/match`, { text: `xx/audio/${hit.audioId.toUpperCase()}.wav` })).body;
    expect(m2.matched.map((x: { recordingId: string }) => x.recordingId)).toEqual([recId]);

    expect((await admin.post(`/api/batches/${sampleBatch}/client-reject`, { recordingIds: [recId] })).status).toBe(400); // 没写原因
    const r = await admin.post(`/api/batches/${sampleBatch}/client-reject`, { recordingIds: [recId], reason: '发音不标准' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rejected).toBe(1);
    expect(r.body.packages).toHaveLength(1);
    const np = r.body.packages[0].id;

    const rec = (await s.db.query<{ status: string; review_tags: string[] }>('select status, review_tags from sy_recordings where id = $1', [recId])).rows[0];
    expect(rec.status).toBe('rejected');
    expect(rec.review_tags).toEqual(['甲方退回']);
    const sent = (await s.db.query<{ status: string; package_id: number; recording_id: string | null }>(
      'select status, package_id, recording_id from sy_sentences where id = $1', [hit.sentenceId],
    )).rows[0];
    expect(sent).toEqual({ status: 'available', package_id: np, recording_id: null });
    const pk = (await s.db.query<{ status: string; published: boolean; size: number; name: string }>('select status, published, size, name from sy_packages where id = $1', [np])).rows[0];
    expect(pk).toMatchObject({ status: 'open', published: false, size: 1 });
    expect(pk.name).toMatch(/^甲方退回/);
    expect((await s.db.query<{ size: number }>('select size from sy_packages where id = $1', [row.package_id])).rows[0].size).toBe(row.size - 1);

    // 台账、再次退回同一条被拒、不再导出
    const list = (await admin.get(`/api/batches/${sampleBatch}/client-rejections`)).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ audioId: hit.audioId, reason: '发音不标准', toPackageId: np });
    expect((await admin.post(`/api/batches/${sampleBatch}/client-reject`, { recordingIds: [recId], reason: 'x' })).status).toBe(409);
    // 再贴一次：说明已经退回过；文本对应的句子正在重录
    const m3 = (await admin.post(`/api/batches/${sampleBatch}/client-reject/match`, { text: `${hit.audioId}.wav` })).body;
    expect(m3.matched).toHaveLength(0);
    expect(m3.unmatched[0].reason).toBe('已经退回过');
    const m4 = (await admin.post(`/api/batches/${sampleBatch}/client-reject/match`, { text: row.text_dialect })).body;
    if (!m4.matched.length && m4.unmatched.length) expect(m4.unmatched[0].reason).toMatch(/退回过|还没录/);
    const plan = await planBatchExport(s.db, sampleBatch, opts({ supplier: 'chunke', onlyNew: false }));
    expect(plan.recordingIds).not.toContain(recId);
    // 内部明细带“甲方退回”表
    const x = await admin.get(`/api/batches/${sampleBatch}/internal-detail.xlsx`);
    expect(x.status).toBe(200);
  });
});

describe('数据大屏', () => {
  it('按区县 / 兼职 / 组织 / 每日汇总；可按批次筛选；能导出 Excel', async () => {
    const all = (await admin.get('/api/stats/overview')).body;
    expect(all.days).toHaveLength(30);
    const d = (await admin.get(`/api/stats/overview?batchId=${sampleBatch}`)).body;
    expect(d.counties.length).toBeGreaterThanOrEqual(SAMPLE_COUNTIES.length);
    const c = d.counties.find((x: { county: string }) => x.county === SAMPLE_COUNTIES[0].county);
    expect(c.sentences).toBeGreaterThan(0);
    expect(c.approvedSec).toBeGreaterThan(0);
    // 发音人结构：年龄段（含没填）、性别（含没填）各自加起来等于有效录音时长
    expect(c.validSec).toBeGreaterThan(0);
    expect(c.demo.sec.old + c.demo.sec.mid + c.demo.sec.young + c.demo.sec.ageUnknown).toBeCloseTo(c.validSec, 3);
    expect(c.demo.sec.male + c.demo.sec.female + c.demo.sec.genderUnknown).toBeCloseTo(c.validSec, 3);
    expect(c.demo.people.old + c.demo.people.mid + c.demo.people.young + c.demo.people.ageUnknown).toBe(c.recorders);
    expect(c.rejected).toBe(1); // 上面甲方退回了一条
    expect(d.totals.approvedSec).toBeCloseTo(d.counties.reduce((a: number, x: { approvedSec: number }) => a + x.approvedSec, 0), 3);
    const x = await admin.get(`/api/stats/overview.xlsx?batchId=${sampleBatch}`);
    expect(x.status).toBe(200);
    expect((await s.client().get('/api/stats/overview')).status).toBe(401);
    // 审核员（qc 账号、开了审核权限的兼职）能看大屏和语音明细；普通兼职不能
    const setReview = async (id: number, on: boolean) => { await s.db.query('update sy_user_profiles set can_review = $2 where id = $1', [id, on ? 1 : 0]); };
    const ids: Record<string, number> = {};
    for (const [name, role, review, want] of [['stats_qc', 'qc', false, 200], ['stats_rv', 'recorder', true, 200], ['stats_rec', 'recorder', false, 403]] as const) {
      const u = await admin.post('/api/users', { username: name, displayName: name, role });
      ids[name] = u.body.id;
      if (review) await setReview(u.body.id, true);
      const cl = s.client();
      await cl.login(name, u.body.tempPassword, 'Passw0rd123');
      expect((await cl.get('/api/stats/overview')).status).toBe(want);
      expect((await cl.get('/api/recordings')).status).toBe(want);
    }
    // 后台账号：兼职审核员带 canReview；取消审核员后变回普通兼职
    const listed = (await admin.get('/api/users')).body as Array<{ id: number; canReview: boolean }>;
    expect(listed.find((u) => u.id === ids.stats_rv)?.canReview).toBe(true);
    expect(listed.find((u) => u.id === ids.stats_rec)?.canReview).toBe(false);
    expect(listed.find((u) => u.id === ids.stats_qc)?.canReview).toBe(true);
    expect((await admin.patch(`/api/workers/${ids.stats_rv}/review`, { canReview: false })).status).toBe(200);
    expect(((await admin.get('/api/users')).body as Array<{ id: number; canReview: boolean }>).find((u) => u.id === ids.stats_rv)?.canReview).toBe(false);
    // 下钻：区县详情（任务包、每日）、兼职详情
    const cd = (await admin.get(`/api/stats/county/${c.id}?batchId=${sampleBatch}`)).body;
    expect(cd.region.county).toBe(SAMPLE_COUNTIES[0].county);
    expect(cd.packages.length).toBeGreaterThan(0);
    expect(cd.packages.reduce((a: number, p: { rejected: number }) => a + p.rejected, 0)).toBe(1);
    expect((await admin.get('/api/stats/county/999999')).status).toBe(404);
    const rid = (await s.db.query<{ recorder_id: number }>(`select recorder_id from sy_client_rejections limit 1`)).rows[0].recorder_id;
    const wd = await admin.get(`/api/stats/worker/${rid}`);
    if (wd.status === 200) {
      expect(wd.body.rejections).toHaveLength(1);
      expect(wd.body.packages.length).toBeGreaterThan(0);
    } else expect(wd.status).toBe(404); // 测试数据的录音人可能不是兼职角色
    const opt = (await admin.get('/api/stats/options')).body;
    expect(opt.batches.some((b: { id: number }) => b.id === sampleBatch)).toBe(true);
    // 期间筛选：只影响期间指标和每日趋势
    const p7 = (await admin.get(`/api/stats/overview?batchId=${sampleBatch}&from=2020-01-01&to=2020-01-07`)).body;
    expect(p7.days).toHaveLength(7);
    expect(p7.totals.periodRecordedSec).toBe(0);
    expect(p7.totals.approvedSec).toBeCloseTo(d.totals.approvedSec, 3);
    // 审核人统计：按操作日志
    const adminId = (await s.db.query<{ id: number }>(`select id from sy_users where role = 'admin' order by id limit 1`)).rows[0].id;
    await audit(s.db, adminId, 'package_approve', String(cd.packages[0].id), { count: 1 });
    const rv = (await admin.get(`/api/stats/overview?batchId=${sampleBatch}`)).body.reviewers;
    const me = rv.find((x: { id: number }) => x.id === adminId);
    expect(me?.approved, JSON.stringify(rv)).toBeGreaterThanOrEqual(1);
    expect(me.approvedSentences).toBeGreaterThanOrEqual(cd.packages[0].size);
    // 审核时长：通过的包里有效录音的音频总长
    expect(cd.packages[0].durationSec).toBeGreaterThan(0);
    expect(me.approvedSec).toBeGreaterThanOrEqual(cd.packages[0].durationSec - 1e-6);
    // 每天每个审核员、审核员详情
    const ov2 = (await admin.get(`/api/stats/overview?batchId=${sampleBatch}`)).body;
    expect(ov2.reviewerDays.some((x: { uid: number; approved: number }) => x.uid === adminId && x.approved >= 1)).toBe(true);
    const rd = (await admin.get(`/api/stats/reviewer/${adminId}?batchId=${sampleBatch}`)).body;
    expect(rd.actions.some((x: { id: number; kind: string }) => x.id === cd.packages[0].id && x.kind === 'approve')).toBe(true);
    expect(rd.days[0].approved).toBeGreaterThanOrEqual(1);
    expect(rd.days.reduce((t: number, x: { approvedSec: number }) => t + x.approvedSec, 0)).toBeCloseTo(me.approvedSec, 3);
    expect(ov2.reviewerDays.filter((x: { uid: number }) => x.uid === adminId).reduce((t: number, x: { approvedSec: number }) => t + x.approvedSec, 0)).toBeCloseTo(me.approvedSec, 3);
    expect((await admin.get('/api/stats/reviewer/999999')).status).toBe(404);
    // 审核列表：审核员列与筛选（我审过的 / 没人审过 / 区县）
    const pkgId = cd.packages[0].id;
    await s.db.query(`update sy_packages set reviewed_by = $1 where id = $2`, [adminId, pkgId]);
    const mine = (await admin.get(`/api/review/packages?status=all&reviewer=me&size=200`)).body;
    expect(mine.items.some((x: { id: number; reviewerId: number }) => x.id === pkgId && x.reviewerId === adminId)).toBe(true);
    expect(mine.items.every((x: { reviewerId: number }) => x.reviewerId === adminId)).toBe(true);
    const byId = (await admin.get(`/api/review/packages?status=all&reviewer=${adminId}&regionId=${c.id}&size=200`)).body;
    expect(byId.items.some((x: { id: number }) => x.id === pkgId)).toBe(true);
    const none = (await admin.get(`/api/review/packages?status=all&reviewer=none&size=200`)).body;
    expect(none.items.some((x: { id: number }) => x.id === pkgId)).toBe(false);
    const fl = (await admin.get('/api/review/filters')).body;
    expect(fl.reviewers.some((x: { id: number }) => x.id === adminId)).toBe(true);
    expect(fl.regions.some((x: { id: number }) => x.id === c.id)).toBe(true);
    expect((await admin.get(`/api/review/packages/${pkgId}`)).body.package.reviewerId).toBe(adminId);
  });
});
