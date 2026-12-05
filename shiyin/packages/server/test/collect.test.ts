import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processRecording } from '@shiyin/shared';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;
let rec: ReturnType<typeof s.client>;
let other: ReturnType<typeof s.client>;
let regionId: number;
let otherRegionId: number;

const SPEAKER = {
  nameAbbr: 'ZXM', gender: 'female', age: 62, occupation: '退休人员',
  nativeProvince: '湖北省', nativeCity: '十堰市', nativeCounty: '竹溪县', residence: '城关镇',
  longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true,
};

/** 生成一条能通过机检的录音（宽带噪声代替人声），seed 不同则音频不同 */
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

function uploadForm(meta: object, wav: Uint8Array) {
  const f = new FormData();
  f.append('meta', JSON.stringify(meta));
  f.append('wav', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'a.wav');
  return f;
}

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await s.db.query(`insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py) values
    ('西南官话', 'xinanguanhua', '湖北省', 'hubei', '十堰市', 'shiyan', '竹溪县', 'zhuxixian'),
    ('吴语', 'wuyu', '上海市', 'shanghai', '', '', '青浦区', 'qingpuqu')`);
  regionId = 1;
  otherRegionId = 2;
  for (let i = 1; i <= 3; i++) {
    await s.db.query('insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values ($1, $2, $3, $4)', [regionId, i, `第${i}句方言。`, `第${i}句普通话。`]);
  }
  const a = await admin.post('/api/users', { username: 'rec1', displayName: '录音员甲', role: 'recorder', regionIds: [regionId] });
  rec = s.client();
  await rec.login('rec1', a.body.tempPassword, 'Recorder123');
  const b = await admin.post('/api/users', { username: 'rec2', displayName: '录音员乙', role: 'recorder', regionIds: [regionId] });
  other = s.client();
  await other.login('rec2', b.body.tempPassword, 'Recorder123');
});
afterAll(async () => { await s.close(); });

describe('采集流程', () => {
  let speakerId: number;
  let speaker2: number;

  it('录音员只能看到、操作自己负责的区县', async () => {
    const list = (await rec.get('/api/regions')).body;
    expect(list.map((r: any) => r.id)).toEqual([regionId]);
    expect((await rec.get(`/api/regions/${otherRegionId}/speakers`)).status).toBe(404);
  });

  it('建档：不符合要求的拦截，符合的分配编号 spk001、spk002', async () => {
    const bad = await rec.post(`/api/regions/${regionId}/speakers`, { ...SPEAKER, age: 18, otherDialects: true });
    expect(bad.status).toBe(400);
    expect(bad.body.problems).toEqual(['不收 20 岁以下的发音人', '会说其他地方方言的不收（容易受干扰）']);
    const a = await rec.post(`/api/regions/${regionId}/speakers`, SPEAKER);
    expect(a.body.code).toBe('spk001');
    speakerId = a.body.id;
    const b = await rec.post(`/api/regions/${regionId}/speakers`, { ...SPEAKER, nameAbbr: 'LJ', gender: 'male', age: 30, occupation: '司机' });
    expect(b.body.code).toBe('spk002');
    speaker2 = b.body.id;
    const d = (await rec.get(`/api/regions/${regionId}/speakers/distribution`)).body;
    expect(d.counts).toEqual({ young: 1, middle: 0, old: 1, male: 1, female: 1 });
  });

  it('派句：同一发音人再取拿到同一句；不同发音人拿到不同的句', async () => {
    const t1 = (await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId })).body.task;
    const again = (await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId })).body.task;
    expect(again.sentenceId).toBe(t1.sentenceId);
    const t2 = (await other.post(`/api/regions/${regionId}/tasks/next`, { speakerId: speaker2 })).body.task;
    expect(t2.sentenceId).not.toBe(t1.sentenceId);
  });

  it('跳过的句子放回池子，但不会马上派回给同一个发音人', async () => {
    const t = (await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId })).body.task;
    expect((await rec.post(`/api/regions/${regionId}/tasks/skip`, { sentenceId: t.sentenceId, speakerId, reason: '文本读不顺' })).body.released).toBe(true);
    const next = (await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId })).body;
    expect(next.task.sentenceId).not.toBe(t.sentenceId);
  });

  it('上传：合格的入库、句子完成；同一 id 重复上传只存一次', async () => {
    const t = (await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId })).body.task;
    const p = goodWav(1);
    expect(p.passed).toBe(true);
    const meta = { id: randomUUID(), sentenceId: t.sentenceId, speakerId, transcript: t.textDialect, noiseScene: '无', clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: { ua: 'test' } };
    const up = await rec.post('/api/recordings', undefined, { form: uploadForm(meta, p.wav) });
    expect(up.status).toBe(200);
    expect(up.body.status).toBe('pending_review');
    const dup = await rec.post('/api/recordings', undefined, { form: uploadForm(meta, p.wav) });
    expect(dup.body).toMatchObject({ duplicate: true, status: 'pending_review' });
    const sent = (await admin.get(`/api/regions/${regionId}/sentences`)).body.items.find((x: any) => x.id === t.sentenceId);
    expect(sent).toMatchObject({ status: 'done', recordingId: meta.id });
    // 管理员能听，别的录音员听不到
    const audio = await fetch(`${s.base}/api/recordings/${meta.id}/audio`, { headers: {} });
    expect(audio.status).toBe(401);
    // 播放器拖动进度条要用 Range
    const whole = await admin.raw(`/api/recordings/${meta.id}/audio`);
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    const all = Buffer.from(await whole.arrayBuffer());
    expect(all.length).toBe(p.wav.length);
    const part = await admin.raw(`/api/recordings/${meta.id}/audio`, { range: 'bytes=100-199' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 100-199/${all.length}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(all.subarray(100, 200))).toBe(true);
    const tail = await admin.raw(`/api/recordings/${meta.id}/audio`, { range: 'bytes=-10' });
    expect(Buffer.from(await tail.arrayBuffer()).equals(all.subarray(all.length - 10))).toBe(true);
    expect((await admin.raw(`/api/recordings/${meta.id}/audio`, { range: `bytes=${all.length}-` })).status).toBe(416);
    const list = (await admin.get(`/api/recordings?regionId=${regionId}`)).body;
    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({ speakerCode: 'spk001', recorderName: '录音员甲', noiseScene: '无' });
  });

  it('同一段音频换个 id 再交，判重复', async () => {
    const t = (await other.post(`/api/regions/${regionId}/tasks/next`, { speakerId: speaker2 })).body.task;
    const p = goodWav(1);
    const meta = { id: randomUUID(), sentenceId: t.sentenceId, speakerId: speaker2, transcript: t.textDialect, noiseScene: '无', clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: {} };
    const r = await other.post('/api/recordings', undefined, { form: uploadForm(meta, p.wav) });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('audio_duplicate');

    // 黑盒测试环境（SKIP_AUDIO_DEDUP=1）不判重复：Chrome 假麦克风会录出完全相同的音频
    s.config.skipAudioDedup = true;
    try {
      const again = await other.post('/api/recordings', undefined, { form: uploadForm({ ...meta, id: randomUUID() }, p.wav) });
      expect(again.status).toBe(200);
    } finally {
      s.config.skipAudioDedup = false;
    }
  });

  it('转写不规范、噪音场景没选：拒收', async () => {
    const t = (await other.post(`/api/regions/${regionId}/tasks/next`, { speakerId: speaker2 })).body.task;
    const p = goodWav(2);
    const base = { id: randomUUID(), sentenceId: t.sentenceId, speakerId: speaker2, clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: {} };
    const r1 = await other.post('/api/recordings', undefined, { form: uploadForm({ ...base, transcript: '你好,世界', noiseScene: '无' }, p.wav) });
    expect(r1.body.code).toBe('bad_text');
    const r2 = await other.post('/api/recordings', undefined, { form: uploadForm({ ...base, transcript: t.textDialect, noiseScene: '' }, p.wav) });
    expect(r2.status).toBe(400);
  });

  it('机检不通过：入库为 machine_failed，句子放回池子', async () => {
    const t = (await other.post(`/api/regions/${regionId}/tasks/next`, { speakerId: speaker2 })).body.task;
    const short = goodWav(3, 1.2); // 不足 2 秒
    expect(short.passed).toBe(false);
    const meta = { id: randomUUID(), sentenceId: t.sentenceId, speakerId: speaker2, transcript: t.textDialect, noiseScene: '有噪音', clientCreatedAt: new Date().toISOString(), clientAnalysis: short.final, device: {} };
    const r = await other.post('/api/recordings', undefined, { form: uploadForm(meta, short.wav) });
    expect(r.body.status).toBe('machine_failed');
    const sent = (await admin.get(`/api/regions/${regionId}/sentences`)).body.items.find((x: any) => x.id === t.sentenceId);
    expect(sent.status).toBe('available');
  });

  it('断网补传时这句已被别人录完：拒收并说明', async () => {
    const done = (await admin.get(`/api/regions/${regionId}/sentences?status=done`)).body.items[0];
    const p = goodWav(4);
    const meta = { id: randomUUID(), sentenceId: done.id, speakerId: speaker2, transcript: done.textDialect, noiseScene: '无', clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: {} };
    const r = await other.post('/api/recordings', undefined, { form: uploadForm(meta, p.wav) });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('sentence_done');
  });

  it('句子派完后提示语料用完', async () => {
    // 把剩下的都标成完成
    await s.db.query(`update sy_sentences set status = 'done' where region_id = $1`, [regionId]);
    const r = await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('pool_empty');
  });

  it('发音人有效时长满 2 小时后不再派句', async () => {
    await s.db.query(`update sy_recordings set voice_sec = 7200 where speaker_id = $1`, [speakerId]);
    const r = await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId });
    expect(r.body.code).toBe('quota_full');
  });
});
