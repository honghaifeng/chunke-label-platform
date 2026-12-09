import { randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processRecording, readWavInfo } from '@shiyin/shared';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;
let rec: ReturnType<typeof s.client>;

function goodWav(seed: number, speechSec = 5) {
  let x = seed >>> 0;
  const r = () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5);
  const rate = 48000;
  const n = Math.round((0.7 + speechSec + 0.6) * rate);
  const a = Math.round(0.7 * rate);
  const b = Math.round((0.7 + speechSec) * rate);
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = r() * (i >= a && i < b ? 0.35 : 0.0035);
  return processRecording(pcm, rate);
}

const SPEAKER = (county: string, province: string, city: string, extra: object = {}) => ({
  nameAbbr: 'ZXM', gender: 'female', age: 62, occupation: '退休人员', nativeProvince: province, nativeCity: city, nativeCounty: county,
  residence: '城关', longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true, ...extra,
});

/** 走正式接口：取句 → 上传 */
async function record(regionId: number, speakerId: number, seed: number, opts: { transcript?: string; noise?: string; sec?: number } = {}) {
  const t = (await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId })).body.task;
  const p = goodWav(seed, opts.sec ?? 5);
  const f = new FormData();
  f.append('meta', JSON.stringify({
    id: randomUUID(), sentenceId: t.sentenceId, speakerId, transcript: opts.transcript ?? t.textDialect, noiseScene: opts.noise ?? '无',
    clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: {},
  }));
  f.append('wav', new Blob([p.wav as BlobPart]), 'a.wav');
  const r = await rec.post('/api/recordings', undefined, { form: f });
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return r.body.id as string;
}

async function exportAndWait(regionIds: number[], options: object) {
  const r = await admin.post('/api/exports', { regionIds, options });
  if (r.status !== 200) return r;
  for (let i = 0; i < 100; i++) {
    const d = (await admin.get(`/api/exports/${r.body.id}`)).body;
    if (d.status !== 'running') return { status: 200, body: { id: r.body.id, ...d } };
    await new Promise((x) => setTimeout(x, 50));
  }
  throw new Error('export timeout');
}

const download = (id: number) => admin.raw(`/api/exports/${id}/download`);

let zx: number; // 竹溪县
let qp: number; // 青浦区（直辖市）

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await s.db.query(`insert into sy_regions(dialect, dialect_py, area, province, province_py, city, city_py, county, county_py) values
    ('西南官话', 'xinanguanhua', '湖广片', '湖北省', 'hubei', '十堰市', 'shiyan', '竹溪县', 'zhuxixian'),
    ('吴语', 'wuyu', '太湖片', '上海市', 'shanghai', '', '', '青浦区', 'qingpuqu')`);
  zx = 1;
  qp = 2;
  for (let i = 1; i <= 6; i++) await s.db.query('insert into sy_sentences(region_id, seq, text_dialect, text_mandarin, category) values (1, $1, $2, $3, $4)', [i, `竹溪第${i}句。`, `竹溪普通话${i}。`, i === 2 ? 'number' : 'normal']);
  for (let i = 1; i <= 3; i++) await s.db.query('insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values (2, $1, $2, $3)', [i, `青浦第${i}句。`, `青浦普通话${i}。`]);
  const a = await admin.post('/api/users', { username: 'rec1', displayName: '录音员', role: 'recorder', regionIds: [zx, qp] });
  rec = s.client();
  await rec.login('rec1', a.body.tempPassword, 'Recorder123');
});
afterAll(async () => { await s.close(); });

describe('按甲方交付格式导出', () => {
  let spkZx: number;
  let spkZx2: number;
  let spkQp: number;
  let firstExportId: number;
  let firstNames: string[];

  it('准备：两个区县各录几条（含一条有噪音、一条改过转写）', async () => {
    spkZx = (await rec.post(`/api/regions/${zx}/speakers`, SPEAKER('竹溪县', '湖北省', '十堰市'))).body.id;
    spkZx2 = (await rec.post(`/api/regions/${zx}/speakers`, SPEAKER('竹溪县', '湖北省', '十堰市', { nameAbbr: 'LJ', gender: 'male', age: 30 }))).body.id;
    spkQp = (await rec.post(`/api/regions/${qp}/speakers`, SPEAKER('青浦区', '上海市', '上海市'))).body.id;
    await record(zx, spkZx, 1);
    await record(zx, spkZx, 2, { noise: '有噪音', transcript: '竹溪第2句改过。' });
    await record(zx, spkZx2, 3, { sec: 12 });
    await record(qp, spkQp, 4);
    await record(qp, spkQp, 5);
  });

  it('预览：目录结构、统计、示例 metadata', async () => {
    const r = await admin.post('/api/exports/preview', { regionIds: [zx, qp], options: { supplier: 'hangzhouchunke' } });
    expect(r.status).toBe(200);
    expect(r.body.root).toMatch(/^source_hangzhouchunke\/试录\/ds_\d{8}$/);
    expect(r.body.totals.audio).toBe(5);
    expect(r.body.excluded).toEqual([]);
    const files = r.body.files.map((f: string) => f.slice(r.body.root.length + 1));
    expect(files).toEqual([
      'wuyu/shanghai/qingpuqu/shanghai_qingpuqu_dataset_info.jsonl',
      'wuyu/shanghai/qingpuqu/shanghai_qingpuqu_metadata.jsonl',
      'wuyu/shanghai/shanghai_dataset_info.jsonl',
      'xinanguanhua/hubei/hubei_dataset_info.jsonl',
      'xinanguanhua/hubei/shiyan/hubei_shiyan_dataset_info.jsonl',
      'xinanguanhua/hubei/shiyan/zhuxixian/hubei_shiyan_zhuxixian_dataset_info.jsonl',
      'xinanguanhua/hubei/shiyan/zhuxixian/hubei_shiyan_zhuxixian_metadata.jsonl',
    ]);
    expect(r.body.counties.find((c: any) => c.dir === 'xinanguanhua/hubei/shiyan/zhuxixian')).toMatchObject({ audio: 3, speakers: 2 });
  });

  it('供应商拼音不合法时拒绝', async () => {
    expect((await admin.post('/api/exports/preview', { regionIds: [zx], options: { supplier: '杭州春科' } })).status).toBe(400);
  });

  it('生成交付包：逐项满足《交付格式》校验准则', async () => {
    const r = await exportAndWait([zx, qp], { supplier: 'hangzhouchunke', dsDate: '20261201', speakerSheet: true });
    expect(r.body.status).toBe('done');
    firstExportId = r.body.id;
    const res = await download(firstExportId);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain(encodeURIComponent('source_hangzhouchunke_试录_ds_20261201'));
    const zip = new AdmZip(Buffer.from(await res.arrayBuffer()));
    const entries = new Map(zip.getEntries().map((e) => [e.entryName, e]));
    const root = 'source_hangzhouchunke/试录/ds_20261201';

    // 竹溪县 metadata
    const zxDir = `${root}/xinanguanhua/hubei/shiyan/zhuxixian`;
    const metaBytes = entries.get(`${zxDir}/hubei_shiyan_zhuxixian_metadata.jsonl`)!.getData();
    expect(metaBytes[0]).not.toBe(0xef); // 无 BOM
    const lines = metaBytes.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.audio_id)).toEqual([
      'hubei_shiyan_zhuxixian_spk001_sample001',
      'hubei_shiyan_zhuxixian_spk001_sample002',
      'hubei_shiyan_zhuxixian_spk002_sample001',
    ]);
    firstNames = lines.map((l) => l.audio_path);
    for (const l of lines) {
      expect(Object.keys(l)).toEqual(['audio_id', 'audio_path', 'duration', 'segments']);
      const seg = l.segments[0];
      // 路径一致性：audio_path 指向的文件存在
      const wavEntry = entries.get(`${zxDir}/${l.audio_path}`);
      expect(wavEntry, l.audio_path).toBeTruthy();
      const info = readWavInfo(new Uint8Array(wavEntry!.getData()));
      expect(info).toMatchObject({ sampleRate: 16000, bitsPerSample: 16, channels: 1, isPcm: true });
      // 时长匹配、逻辑自洽
      expect(seg.start_time).toBeLessThan(seg.end_time);
      expect(seg.end_time).toBeLessThanOrEqual(info.durationSec + 1e-6);
      expect(l.duration).toBeCloseTo(seg.end_time - seg.start_time, 3);
      // 首尾静音 100～500ms（文件内、语音外）
      expect(seg.start_time * 1000).toBeGreaterThanOrEqual(100);
      expect((info.durationSec - seg.end_time) * 1000).toBeGreaterThanOrEqual(100);
      expect(seg.start_time * 1000).toBeLessThanOrEqual(500);
      expect(seg.speaker_id).toMatch(/^SPK00[12]$/);
      expect(seg.extra_info).toMatchObject({ language: '西南官话', area: '湖广片', 省级: '湖北省', 地级: '十堰市', '区/县级': '竹溪县' });
      expect(Object.keys(seg)).toEqual(['segment_id', 'start_time', 'end_time', 'raw_transcript', 'transcript', 'speaker_id', 'standardized_text', 'extra_info']);
    }
    expect(lines[1].segments[0]).toMatchObject({ raw_transcript: '竹溪第2句。', transcript: '竹溪第2句改过。', standardized_text: '竹溪普通话2。' });
    expect(lines[1].segments[0].extra_info.噪音场景).toBe('有噪音');
    expect(lines[0].segments[0].extra_info).toMatchObject({ 噪音场景: '无', gender: 'female', age: 62 });

    // 三级 dataset_info，每个文件只有一行
    const info = (p: string) => {
      const t = entries.get(p)!.getData().toString('utf8').trim();
      expect(t.split('\n')).toHaveLength(1);
      return JSON.parse(t);
    };
    const county = info(`${zxDir}/hubei_shiyan_zhuxixian_dataset_info.jsonl`);
    expect(county).toMatchObject({ area: 'hubei_shiyan_zhuxixian', language: 'xinanguanhua', sample_rate: 16000, bit: 16, audio_number: 3 });
    expect(county.length).toBeCloseTo(lines.reduce((a, l) => a + l.duration, 0), 3);
    expect(info(`${root}/xinanguanhua/hubei/shiyan/hubei_shiyan_dataset_info.jsonl`)).toMatchObject({ area: 'hubei_shiyan', audio_number: 3 });
    expect(info(`${root}/xinanguanhua/hubei/hubei_dataset_info.jsonl`)).toMatchObject({ area: 'hubei', audio_number: 3 });

    // 直辖市：两级
    expect(info(`${root}/wuyu/shanghai/qingpuqu/shanghai_qingpuqu_dataset_info.jsonl`)).toMatchObject({ area: 'shanghai_qingpuqu', language: 'wuyu', audio_number: 2 });
    expect(info(`${root}/wuyu/shanghai/shanghai_dataset_info.jsonl`)).toMatchObject({ area: 'shanghai', audio_number: 2 });
    const qpLine = JSON.parse(entries.get(`${root}/wuyu/shanghai/qingpuqu/shanghai_qingpuqu_metadata.jsonl`)!.getData().toString('utf8').split('\n')[0]);
    // 发音人编号全局唯一：竹溪两人 spk001、spk002，青浦是第 3 个建档的 → spk003
    expect(qpLine.audio_id).toBe('shanghai_qingpuqu_spk003_sample001');
    expect(qpLine.segments[0].extra_info).toMatchObject({ 省级: '上海市', 地级: '上海市', '区/县级': '青浦区' });

    // 发音人信息表
    const sheet = entries.get(`${root}/其它文件/发音人信息.xlsx`);
    expect(sheet).toBeTruthy();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(sheet!.getData() as never);
    expect(wb.worksheets[0].actualRowCount).toBe(4); // 表头 + 3 个发音人
  });

  it('已交付的不会再导出；作废后可以重新导出，文件名不变', async () => {
    const again = await admin.post('/api/exports', { regionIds: [zx, qp], options: { supplier: 'hangzhouchunke' } });
    expect(again.status).toBe(400);
    expect((await admin.post(`/api/exports/${firstExportId}/void`, { reason: '测试' })).status).toBe(200);
    const pre = await admin.post('/api/exports/preview', { regionIds: [zx], options: { supplier: 'hangzhouchunke' } });
    expect(pre.body.totals.audio).toBe(3);
    expect(pre.body.sampleWav.map((p: string) => p.split('/').pop())).toEqual(firstNames.map((p) => p.split('/').pop()));
  });

  it('新录的接着编号；与已交付文本重复的被剔除', async () => {
    const r = await exportAndWait([zx], { supplier: 'hangzhouchunke' });
    expect(r.body.status).toBe('done');
    await record(zx, spkZx, 6);
    await record(zx, spkZx, 7, { transcript: '竹溪第2句改过。' }); // 与已交付的文本相同
    const pre = await admin.post('/api/exports/preview', { regionIds: [zx], options: { supplier: 'hangzhouchunke' } });
    expect(pre.body.sampleWav.map((p: string) => p.split('/').pop())).toEqual(['hubei_shiyan_zhuxixian_spk001_sample003.wav']);
    expect(pre.body.excluded).toHaveLength(1);
    expect(pre.body.excluded[0].reasons).toEqual(['转写与已交付的录音重复']);
  });

  it('模板选项：_train 后缀、文件名带方言前缀、时间戳覆盖整个文件、小写 speaker_id', async () => {
    const pre = await admin.post('/api/exports/preview', {
      regionIds: [qp],
      options: { supplier: 'hangzhouchunke', phase: '正式', metaSuffix: '_train', wavDialectPrefix: true, timing: 'file', speakerIdUpper: false },
    });
    // 青浦已交付过一次（第一次导出被作废，第二次只导了竹溪），所以还能导
    expect(pre.body.root).toMatch(/^source_hangzhouchunke\/正式\//);
    expect(pre.body.files.some((f: string) => f.endsWith('shanghai_qingpuqu_metadata_train.jsonl'))).toBe(true);
    expect(pre.body.sampleWav[0].split('/').pop()).toBe('wuyu_shanghai_qingpuqu_spk003_sample001.wav');
    const seg = pre.body.sampleMetadata.segments[0];
    expect(seg.start_time).toBe(0);
    expect(seg.speaker_id).toBe('spk003');
    expect(pre.body.sampleMetadata.duration).toBe(seg.end_time);
  });

  it('非管理员不能导出、下载', async () => {
    expect((await rec.get('/api/exports')).status).toBe(403);
    expect((await rec.post('/api/exports/preview', { regionIds: [zx], options: { supplier: 'x' } })).status).toBe(403);
  });
});
