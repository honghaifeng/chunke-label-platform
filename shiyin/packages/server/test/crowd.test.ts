import { randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processRecording } from '@shiyin/shared';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;

/** 按甲方需求包格式造一个区县的 metadata.jsonl（与真实样例“试录-春客11-16”同结构） */
function countyJsonl(p: string, c: string, k: string, n: number, prefix: string) {
  return Array.from({ length: n }, (_, i) => JSON.stringify({
    audio_id: '', audio_path: '', duration: null,
    segments: [{
      segment_id: null, start_time: null, end_time: null,
      raw_transcript: `${prefix}第${i + 1}句方言。`, transcript: `${prefix}第${i + 1}句方言。`, standardized_text: `${prefix}第${i + 1}句普通话。`,
      extra_info: { language: '西南官话', gender: '', area: '', age: null, 省级: p, 地级: c, '区/县级': k, 噪音场景: '' },
    }],
  })).join('\n') + '\n';
}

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

const PROFILE = (phone: string, county: string, city = '十堰市', extra: object = {}) => ({
  phone, password: 'Worker123', displayName: `兼职${phone.slice(-4)}`, gender: 'female', age: 45, occupation: '上班族',
  homeProvince: '湖北省', homeCity: city, homeCounty: county,
  longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true, ...extra,
});

async function upload(c: ReturnType<typeof s.client>, sentenceId: number, opts: { seed: number; sec?: number; forced?: boolean; transcript: string }) {
  const p = goodWav(opts.seed, opts.sec ?? 5);
  const f = new FormData();
  f.append('meta', JSON.stringify({
    id: randomUUID(), sentenceId, speakerId: 0, transcript: opts.transcript, noiseScene: '无', forced: opts.forced ?? false,
    clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: {},
  }));
  f.append('wav', new Blob([p.wav as BlobPart]), 'a.wav');
  return c.post('/api/recordings', undefined, { form: f });
}

let invite = '';
let workerA: ReturnType<typeof s.client>;
let workerB: ReturnType<typeof s.client>;
let workerC: ReturnType<typeof s.client>;
let batchId = 0;

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
});
afterAll(async () => { await s.close(); });

describe('众包：组织邀请 → 注册', () => {
  it('管理员建组织，拿到邀请码', async () => {
    const r = await admin.post('/api/orgs', { name: '十堰兼职一组' });
    expect(r.status).toBe(200);
    invite = (await admin.get('/api/orgs')).body[0].inviteCode;
    expect(invite).toMatch(/^[a-z2-9]{8}$/);
    expect((await s.client().get(`/api/join/${invite}`)).body.orgName).toBe('十堰兼职一组');
    expect((await s.client().get('/api/join/nonexist')).status).toBe(404);
  });

  it('兼职注册：资格不符拦截；注册成功即登录；手机号不能重复', async () => {
    const bad = await s.client().post(`/api/join/${invite}/register`, PROFILE('13800000009', '竹溪县', '十堰市', { age: 18 }));
    expect(bad.status).toBe(400);
    expect(bad.body.problems).toContain('不收 20 岁以下的发音人');
    workerA = s.client();
    expect((await workerA.post(`/api/join/${invite}/register`, PROFILE('13800000001', '竹溪县'))).status).toBe(200);
    expect((await workerA.get('/api/w/me')).body).toMatchObject({ orgName: '十堰兼职一组', homeCounty: '竹溪县' });
    workerB = s.client();
    await workerB.post(`/api/join/${invite}/register`, PROFILE('13800000002', '竹溪', '十堰'));
    workerC = s.client();
    await workerC.post(`/api/join/${invite}/register`, PROFILE('13800000003', '宜都市', '宜昌市'));
    expect((await s.client().post(`/api/join/${invite}/register`, PROFILE('13800000001', '竹溪县'))).status).toBe(409);
  });

  it('兼职不能访问后台接口', async () => {
    expect((await workerA.get('/api/batches')).status).toBe(403);
    expect((await workerA.get('/api/workers')).status).toBe(403);
  });
});

describe('导入需求包 → 切任务包 → 发布 → 抢单', () => {
  it('上传整个文件夹：按区县每 100 句切包，不足 100 的单独成包；拼音用甲方的', async () => {
    const f = new FormData();
    const files: Array<[string, string]> = [
      ['试录-春客11-16/shiyan/zhuxixian/hubei_shiyan_zhuxixian_metadata.jsonl', countyJsonl('湖北省', '十堰市', '竹溪县', 230, '竹溪')],
      ['试录-春客11-16/yichang/yidushi/hubei_yichang_yidushi_metadata.jsonl', countyJsonl('湖北省', '宜昌市', '宜都市', 20, '宜都')],
      ['试录-春客11-16/yichang/yidushi/西南官话_湖北省_宜昌市_宜都市.xlsx', 'not really xlsx'],
    ];
    for (const [p, c] of files) f.append('files', new Blob([c]), p.split('/').pop());
    f.append('paths', JSON.stringify(files.map((x) => x[0])));
    const pre = await admin.post('/api/batches/import/preview', undefined, { form: f });
    expect(pre.status).toBe(200);
    expect(pre.body.suggestedName).toBe('试录-春客11-16');
    expect(pre.body.counties.map((c: any) => [c.county, c.sentences, c.dir])).toEqual([
      ['竹溪县', 230, 'xinanguanhua/hubei/shiyan/zhuxixian'],
      ['宜都市', 20, 'xinanguanhua/hubei/yichang/yidushi'],
    ]);
    expect(pre.body.ignored).toBe(0); // xlsx 用来读参考时长，不算忽略
    const done = await admin.post('/api/batches/import/commit', { token: pre.body.token, name: '试录-春客11-16', phase: '试录', packageSize: 100 });
    expect(done.body).toMatchObject({ sentences: 250, packages: 4, skipped: 0 });
    batchId = done.body.id;
    const detail = (await admin.get(`/api/batches/${batchId}`)).body;
    expect(detail.packages.map((p: any) => [p.county, p.seq, p.size, p.status])).toEqual([
      ['竹溪县', 1, 100, 'open'], ['竹溪县', 2, 100, 'open'], ['竹溪县', 3, 30, 'open'], ['宜都市', 1, 20, 'open'],
    ]);
  });

  it('也能上传 zip', async () => {
    const zip = new AdmZip();
    zip.addFile('pkg/shiyan/fangxian/hubei_shiyan_fangxian_metadata.jsonl', Buffer.from(countyJsonl('湖北省', '十堰市', '房县', 3, '房县')));
    const f = new FormData();
    f.append('files', new Blob([zip.toBuffer() as BlobPart]), 'pkg.zip');
    const pre = await admin.post('/api/batches/import/preview', undefined, { form: f });
    expect(pre.body.counties).toHaveLength(1);
    expect(pre.body.counties[0]).toMatchObject({ county: '房县', sentences: 3 });
  });

  it('只发布选中的包：批次跟着发布，兼职只看得到选中的；包可以改名；取消发布后又看不到', async () => {
    const pkgs = (await admin.get(`/api/batches/${batchId}`)).body.packages;
    expect(pkgs.every((p: any) => !p.published)).toBe(true);
    const p2 = pkgs[1].id;
    expect((await admin.post(`/api/batches/${batchId}/packages/publish`, { ids: [] })).status).toBe(400);
    expect((await admin.post(`/api/batches/${batchId}/packages/publish`, { ids: [p2] })).body).toEqual({ changed: 1, batchPublished: true });
    const d = (await admin.get(`/api/batches/${batchId}`)).body;
    expect(d.batch.status).toBe('published');
    expect(d.packages.map((p: any) => p.published)).toEqual([false, true, false, false]);
    expect((await admin.patch(`/api/batches/packages/${p2}`, { name: '竹溪 · 试录第一轮' })).body).toEqual({ ok: true, name: '竹溪 · 试录第一轮' });
    expect((await admin.patch(`/api/batches/packages/${p2}`, { name: 'x'.repeat(51) })).status).toBe(400);
    const a = (await workerA.get('/api/w/packages')).body.available;
    expect(a.map((p: any) => [p.seq, p.name])).toEqual([[2, '竹溪 · 试录第一轮']]);
    expect((await workerA.post(`/api/w/packages/${pkgs[0].id}/claim`)).status).toBe(409);
    expect((await admin.post(`/api/batches/${batchId}/packages/publish`, { ids: [p2], published: false })).body).toEqual({ changed: 1, batchPublished: false });
    expect((await workerA.get('/api/w/packages')).body.available).toEqual([]);
    await admin.patch(`/api/batches/packages/${p2}`, { name: '' });
    expect((await admin.get(`/api/batches/packages/${p2}`)).body.package.name).toBeNull();
  });

  it('未发布的批次兼职看不到；发布后只看到自己区县的包', async () => {
    expect((await workerA.get('/api/w/packages')).body.available).toEqual([]);
    expect((await admin.post(`/api/batches/${batchId}/status`, { status: 'published' })).status).toBe(200);
    const a = (await workerA.get('/api/w/packages')).body;
    expect(a.matched).toBe(true);
    expect(a.available.map((p: any) => [p.county, p.seq])).toEqual([['竹溪县', 1], ['竹溪县', 2], ['竹溪县', 3]]);
    // B 填的是“十堰/竹溪”（不带“市/县”），也能匹配
    expect((await workerB.get('/api/w/packages')).body.available).toHaveLength(3);
    expect((await workerC.get('/api/w/packages')).body.available.map((p: any) => p.county)).toEqual(['宜都市']);
  });

  it('抢单：先到先得；同时只能领 1 个；别的区县的包领不了', async () => {
    const pkgs = (await workerA.get('/api/w/packages')).body.available;
    expect((await workerA.post(`/api/w/packages/${pkgs[0].id}/claim`)).status).toBe(200);
    expect((await workerB.post(`/api/w/packages/${pkgs[0].id}/claim`)).status).toBe(409);
    expect((await workerA.post(`/api/w/packages/${pkgs[1].id}/claim`)).status).toBe(409);
    const yidu = (await workerC.get('/api/w/packages')).body.available[0];
    expect((await workerA.post(`/api/w/packages/${yidu.id}/claim`)).status).toBe(409);
    expect((await workerB.post(`/api/w/packages/${pkgs[1].id}/claim`)).status).toBe(200);
  });
});

describe('录音：机检、强制提交、重录', () => {
  let pkgId = 0;
  let items: any[] = [];

  it('领到的包能看到 100 句，别人的包看不到', async () => {
    const mine = (await workerA.get('/api/w/packages')).body.mine;
    pkgId = mine[0].id;
    const d = (await workerA.get(`/api/w/packages/${pkgId}`)).body;
    items = d.items;
    expect(items).toHaveLength(100);
    expect(d.speaker.code).toBe('spk001');
    expect((await workerB.get(`/api/w/packages/${pkgId}`)).status).toBe(404);
  });

  it('机检通过的直接算录完；不过的不强制提交就不算', async () => {
    const ok = await upload(workerA, items[0].sentenceId, { seed: 1, transcript: items[0].textDialect });
    expect(ok.body).toMatchObject({ status: 'pending_review', forced: false });
    const fail = await upload(workerA, items[1].sentenceId, { seed: 2, sec: 1.2, transcript: items[1].textDialect });
    expect(fail.body.status).toBe('machine_failed');
    const forced = await upload(workerA, items[1].sentenceId, { seed: 3, sec: 1.2, forced: true, transcript: items[1].textDialect });
    expect(forced.body).toMatchObject({ status: 'pending_review', forced: true });
    // 别人不能往这个包里交
    expect((await upload(workerB, items[2].sentenceId, { seed: 4, transcript: items[2].textDialect })).body.code).toBe('package_lost');
  });

  it('重录同一句：以新的为准，旧的作废', async () => {
    const again = await upload(workerA, items[0].sentenceId, { seed: 5, sec: 6, transcript: items[0].textDialect });
    expect(again.body.status).toBe('pending_review');
    const d = (await workerA.get(`/api/w/packages/${pkgId}`)).body;
    expect(d.package.recorded).toBe(2);
    expect(d.items[0].recordingId).toBe(again.body.id);
    expect((await s.db.query(`select count(*) as n from sy_recordings where status = 'superseded'`)).rows[0]).toEqual({ n: 1 });
  });

  it('没录完不能提交；领了的包可以放弃', async () => {
    expect((await workerA.post(`/api/w/packages/${pkgId}/submit`)).status).toBe(409);
    const bPkg = (await workerB.get('/api/w/packages')).body.mine[0];
    expect((await workerB.post(`/api/w/packages/${bPkg.id}/release`)).status).toBe(200);
  });

  it('后台：兼职累计时长按真实录音时长；任务包进度；强制提交数', async () => {
    const workers = (await admin.get('/api/workers')).body;
    const a = workers.find((w: any) => w.phone === '13800000001');
    expect(a).toMatchObject({ orgName: '十堰兼职一组', recordings: 2, forced: 1, failedTakes: 1, activePackages: 1, settledSec: 0, reviewSec: 0 });
    const real = (await s.db.query<{ d: number }>(`select sum(duration_sec) as d from sy_recordings where recorder_id = $1 and status = 'pending_review'`, [a.id])).rows[0].d;
    expect(a.activeSec).toBeCloseTo(real, 6); // 录制中，未审核，不计入实际时长
    const pkg = (await admin.get(`/api/batches/${batchId}`)).body.packages.find((p: any) => p.id === pkgId);
    expect(pkg).toMatchObject({ status: 'claimed', recorded: 2, forced: 1, workerName: '兼职0001', orgName: '十堰兼职一组' });
    const detail = (await admin.get(`/api/batches/packages/${pkgId}`)).body;
    expect(detail.items.slice(0, 2).map((x: any) => [x.status, x.forced, x.attempts])).toEqual([['done', false, 2], ['done', true, 2]]);
    expect((await admin.get(`/api/recordings?recorderId=${a.id}&forced=1`)).body.total).toBe(1);
  });
});

describe('按批次导出语音包（交付格式）', () => {
  // 供应商必填；日期分区固定，路径可预期
  const SUP = 'supplier=hangzhouchunke&dsDate=20261207';
  const SUPB = { supplier: 'hangzhouchunke', dsDate: '20261207' };
  const TOP = 'source_hangzhouchunke';
  const R = `${TOP}/试录/ds_20261207/xinanguanhua/hubei/shiyan/zhuxixian`;
  it('回填甲方模板、交付目录；附明细表；只导新增', async () => {
    // 默认只导出审核通过的任务包
    expect((await admin.get(`/api/batches/${batchId}/export/preview?${SUP}`)).body.totals.audio).toBe(0);
    expect((await admin.get(`/api/batches/${batchId}/export/preview`)).status).toBe(400); // 没填供应商
    const pre = (await admin.get(`/api/batches/${batchId}/export/preview?reviewedOnly=false&${SUP}`)).body;
    expect(pre.totals).toMatchObject({ audio: 2, forced: 1 });
    expect(pre.check.errors).toEqual([]);
    const r = await admin.post(`/api/batches/${batchId}/export`, { reviewedOnly: false, ...SUPB });
    expect(r.status).toBe(200);
    let st: any;
    for (let i = 0; i < 100; i++) {
      st = (await admin.get(`/api/exports/${r.body.id}`)).body;
      if (st.status !== 'running') break;
      await new Promise((x) => setTimeout(x, 50));
    }
    expect(st.status).toBe('done');
    const res = await admin.raw(`/api/exports/${r.body.id}/download`);
    expect(decodeURIComponent(res.headers.get('content-disposition') ?? '')).toContain('试录-春客11-16_语音包');
    const zip = new AdmZip(Buffer.from(await res.arrayBuffer()));
    const names = zip.getEntries().map((e) => e.entryName).sort();
    expect(names).toEqual([
      `${TOP}/试录/ds_20261207/xinanguanhua/hubei/hubei_dataset_info.jsonl`,
      `${TOP}/试录/ds_20261207/xinanguanhua/hubei/shiyan/hubei_shiyan_dataset_info.jsonl`,
      `${R}/audio/hubei_shiyan_zhuxixian_spk001_sample001.wav`,
      `${R}/audio/hubei_shiyan_zhuxixian_spk001_sample002.wav`,
      `${R}/hubei_shiyan_zhuxixian_dataset_info.jsonl`,
      `${R}/hubei_shiyan_zhuxixian_metadata.jsonl`,
    ].sort());
    const lines = zip.getEntry(`${R}/hubei_shiyan_zhuxixian_metadata.jsonl`)!.getData().toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.segments[0].raw_transcript)).toEqual(['竹溪第1句方言。', '竹溪第2句方言。']);
    // 字段顺序与测试通过的样例一致（数据库 jsonb 会打乱键顺序，导出时必须恢复）
    expect(Object.keys(lines[0])).toEqual(['audio_id', 'audio_path', 'duration', 'segments']);
    expect(Object.keys(lines[0].segments[0])).toEqual(['segment_id', 'start_time', 'end_time', 'raw_transcript', 'transcript', 'standardized_text', 'speaker_id', 'extra_info']);
    expect(Object.keys(lines[0].segments[0].extra_info)).toEqual(['language', 'gender', 'area', 'age', '省级', '地级', '区/县级', '噪音场景']);
    const seg = lines[0].segments[0];
    expect(lines[0]).toMatchObject({ audio_id: 'hubei_shiyan_zhuxixian_spk001_sample001', audio_path: 'audio/hubei_shiyan_zhuxixian_spk001_sample001.wav' });
    expect(seg).toMatchObject({ segment_id: 1, speaker_id: 'spk001', standardized_text: '竹溪第1句普通话。' });
    expect(seg.extra_info).toMatchObject({ language: '西南官话', gender: 'female', age: 45, 省级: '湖北省', 地级: '十堰市', '区/县级': '竹溪县', 噪音场景: '无' });
    expect(lines[0].duration).toBeCloseTo(seg.end_time - seg.start_time, 3);
    // 内部明细（不进交付包）：兼职、强制提交、审核状态；导出过的有音频编号
    const xr = await admin.raw(`/api/batches/${batchId}/internal-detail.xlsx`);
    expect(xr.status).toBe(200);
    expect(decodeURIComponent(xr.headers.get('content-disposition') ?? '')).toContain('_内部明细.xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await xr.arrayBuffer()) as never);
    const ws = wb.getWorksheet('录音明细')!;
    expect(ws.actualRowCount).toBe(3);
    const vals = (n: number) => (ws.getRow(n).values as unknown[]).slice(1);
    expect(vals(1)).toContain('兼职姓名');
    expect(vals(2)[0]).toBe('hubei_shiyan_zhuxixian_spk001_sample001');
    expect(vals(3)).toContain('是');
    expect(wb.getWorksheet('发音人信息')!.actualRowCount).toBe(2);
    // 按区县筛选：不存在的区县没有数据行
    const none = new ExcelJS.Workbook();
    await none.xlsx.load((await (await admin.raw(`/api/batches/${batchId}/internal-detail.xlsx?regionIds=999999`)).arrayBuffer()) as never);
    expect(none.getWorksheet('录音明细')!.actualRowCount).toBe(1);
    // 再导一次：没有新增
    expect((await admin.post(`/api/batches/${batchId}/export`, { reviewedOnly: false, ...SUPB })).status).toBe(400);
    expect((await admin.get(`/api/batches/${batchId}/export/preview?onlyNew=false&reviewedOnly=false&${SUP}`)).body.totals.audio).toBe(2);
  });

  it('时间戳口径：默认覆盖整个文件（duration = wav 时长，与样例一致）', async () => {
    const r = await admin.post(`/api/batches/${batchId}/export`, { reviewedOnly: false, onlyNew: false, ...SUPB });
    expect(r.status).toBe(200);
    let st: any;
    for (let i = 0; i < 100; i++) {
      st = (await admin.get(`/api/exports/${r.body.id}`)).body;
      if (st.status !== 'running') break;
      await new Promise((x) => setTimeout(x, 50));
    }
    expect(st.status).toBe('done');
    const zip = new AdmZip(Buffer.from(await (await admin.raw(`/api/exports/${r.body.id}/download`)).arrayBuffer()));
    const line = JSON.parse(zip.getEntry(`${R}/hubei_shiyan_zhuxixian_metadata.jsonl`)!.getData().toString('utf8').split('\n')[0]);
    const wav = zip.getEntry(`${R}/${line.audio_path}`)!.getData();
    const wavSec = (wav.length - 44) / 2 / 16000;
    expect(line.segments[0].start_time).toBe(0);
    expect(line.segments[0].end_time).toBeCloseTo(wavSec, 2);
    expect(line.duration).toBeCloseTo(wavSec, 2);
  });

  it('作废导出：录音只在这次导出里的，退回“未导出”，可以按增量重导；还在别的有效导出里的不退回', async () => {
    const list = (await admin.get('/api/exports?kind=batch')).body.filter((e: any) => e.batchId === batchId && e.status === 'done');
    expect(list.length).toBe(2); // 上面两次：第一次增量、第二次全量，两次都含这 2 条
    const [newer, older] = [...list].sort((a: any, b: any) => b.id - a.id);
    const fresh = async () => (await admin.get(`/api/batches/${batchId}/export/preview?reviewedOnly=false&${SUP}`)).body.totals.audio;

    // 作废全量那次：录音仍在第一次的有效导出里，增量还是 0
    expect((await admin.post(`/api/exports/${newer.id}/void`, { reason: '测试' })).body).toEqual({ ok: true, restored: 0 });
    expect(await fresh()).toBe(0);
    expect((await admin.get('/api/recordings?batchId=' + batchId + '&exported=1&status=all')).body.total).toBe(2);

    // 再作废第一次：2 条退回未导出，增量能重新导
    expect((await admin.post(`/api/exports/${older.id}/void`, {})).body).toEqual({ ok: true, restored: 2 });
    expect(await fresh()).toBe(2);
    expect((await admin.get('/api/recordings?batchId=' + batchId + '&exported=0&status=all')).body.total).toBeGreaterThanOrEqual(2);
    const r = await admin.post(`/api/batches/${batchId}/export`, { reviewedOnly: false, ...SUPB });
    expect(r.status).toBe(200);
    for (let i = 0; i < 100; i++) {
      if ((await admin.get(`/api/exports/${r.body.id}`)).body.status !== 'running') break;
      await new Promise((x) => setTimeout(x, 50));
    }
    expect(await fresh()).toBe(0);
    // 重导的文件名（sample 编号）不变
    const zip = new AdmZip(Buffer.from(await (await admin.raw(`/api/exports/${r.body.id}/download`)).arrayBuffer()));
    expect(zip.getEntries().map((e) => e.entryName).filter((n) => n.endsWith('.wav')).sort()).toEqual([
      `${R}/audio/hubei_shiyan_zhuxixian_spk001_sample001.wav`,
      `${R}/audio/hubei_shiyan_zhuxixian_spk001_sample002.wav`,
    ]);
  });
});

describe('任务包时限、审核与结算', () => {
  let bid = 0;
  let p1 = 0;
  let p2 = 0;
  let workerD: ReturnType<typeof s.client>;
  let workerE: ReturnType<typeof s.client>;
  const items = async (c: ReturnType<typeof s.client>, id: number) => (await c.get(`/api/w/packages/${id}`)).body.items as any[];
  const recordAll = async (c: ReturnType<typeof s.client>, id: number, seed: number) => {
    for (const [i, it] of (await items(c, id)).entries()) {
      if (it.status === 'done') continue;
      expect((await upload(c, it.sentenceId, { seed: seed + i, transcript: 'ignored' })).body.status).toBe('pending_review');
    }
  };

  beforeAll(async () => {
    const f = new FormData();
    f.append('files', new Blob([countyJsonl('湖北省', '十堰市', '竹山县', 5, '竹山')]), 'hubei_shiyan_zhushanxian_metadata.jsonl');
    f.append('paths', JSON.stringify(['审核批次/shiyan/zhushanxian/hubei_shiyan_zhushanxian_metadata.jsonl']));
    const pre = await admin.post('/api/batches/import/preview', undefined, { form: f });
    bid = (await admin.post('/api/batches/import/commit', { token: pre.body.token, name: '审核批次', packageSize: 3 })).body.id;
    await admin.post(`/api/batches/${bid}/status`, { status: 'published' });
    [p1, p2] = (await admin.get(`/api/batches/${bid}`)).body.packages.map((p: any) => p.id);
    workerD = s.client();
    await workerD.post(`/api/join/${invite}/register`, PROFILE('13800000004', '竹山县'));
    workerE = s.client();
    await workerE.post(`/api/join/${invite}/register`, PROFILE('13800000005', '竹山县'));
  });

  it('领取后有 12 小时期限；文字直接用甲方原文', async () => {
    expect((await workerD.post(`/api/w/packages/${p1}/claim`)).status).toBe(200);
    const mine = (await workerD.get('/api/w/packages')).body.mine[0];
    const left = new Date(mine.deadlineAt).getTime() - Date.now();
    expect(left).toBeGreaterThan(11.9 * 3600_000);
    expect(left).toBeLessThanOrEqual(12 * 3600_000);
    await recordAll(workerD, p1, 100);
    const t = (await s.db.query<{ transcript: string }>('select c.transcript from sy_recordings c where c.package_id = $1 limit 1', [p1])).rows[0].transcript;
    expect(t).toMatch(/^竹山第[0-9]句方言。$/);
  });

  it('超时没提交：自动释放，已录的保留在后台（已释放，不计时长）', async () => {
    await s.db.query(`update sy_packages set deadline_at = ts_add(now(), -60) where id = $1`, [p1]);
    const w = (await workerD.get('/api/w/packages')).body;
    expect(w.mine).toEqual([]);
    expect(w.lost).toMatchObject([{ id: p1, outcome: 'expired' }]);
    expect(w.available.map((p: any) => p.id)).toContain(p1);
    expect((await workerD.get(`/api/w/packages/${p1}`)).status).toBe(404);
    const rel = (await admin.get(`/api/recordings?batchId=${bid}&status=released`)).body;
    expect(rel.total).toBe(3);
    expect((await admin.get(`/api/recordings?batchId=${bid}`)).body.total).toBe(0);
    const detail = (await admin.get(`/api/batches/packages/${p1}`)).body;
    expect(detail.package.status).toBe('open');
    expect(detail.items.every((x: any) => x.status === 'available')).toBe(true);
    expect(detail.claims).toMatchObject([{ outcome: 'expired', recordings: 3 }]);
    const d = (await admin.get('/api/workers')).body.find((x: any) => x.phone === '13800000004');
    expect(d).toMatchObject({ expiredPackages: 1, settledSec: 0, activeSec: 0 });
  });

  it('提交后待审核；退回修改只需重录勾选的句子；通过后才计入实际时长', async () => {
    expect((await workerD.post(`/api/w/packages/${p1}/claim`)).status).toBe(200);
    await recordAll(workerD, p1, 200);
    expect((await workerD.post(`/api/w/packages/${p1}/submit`)).status).toBe(200);
    let me = (await workerD.get('/api/w/me')).body.stats;
    expect(me.settledSec).toBe(0);
    expect(me.reviewSec).toBeGreaterThan(0);

    const its = (await admin.get(`/api/batches/packages/${p1}`)).body.items;
    expect((await admin.post(`/api/batches/packages/${p1}/return`, {})).status).toBe(400);
    const ret = await admin.post(`/api/batches/packages/${p1}/return`, { sentenceIds: [its[1].id], note: '第2句读错了' });
    expect(ret.body).toEqual({ rejected: 1 });
    const back = (await workerD.get('/api/w/packages')).body.mine[0];
    expect(back).toMatchObject({ id: p1, status: 'claimed', reviewNote: '第2句读错了', returnedCount: 1, recorded: 2 });
    await recordAll(workerD, p1, 300);
    expect((await workerD.post(`/api/w/packages/${p1}/submit`)).status).toBe(200);

    expect((await admin.post('/api/batches/packages/approve', { ids: [p1] })).body).toEqual({ approved: 1, labelTasks: 0 });
    expect((await admin.post('/api/batches/packages/approve', { ids: [p1] })).status).toBe(409);
    me = (await workerD.get('/api/w/me')).body.stats;
    const approved = (await s.db.query<{ d: number }>(`select sum(duration_sec) as d from sy_recordings where package_id = $1 and status = 'approved'`, [p1])).rows[0].d;
    expect(me.settledSec).toBeCloseTo(approved, 6);
    expect(me.reviewSec).toBe(0);
    expect(me.approvedPackages).toBe(1);
    // 默认导出只含审核通过的
    expect((await admin.get(`/api/batches/${bid}/export/preview?supplier=hangzhouchunke`)).body.totals.audio).toBe(3);
  });

  it('作废重发：整包作废，重新开放；延期', async () => {
    expect((await workerE.post(`/api/w/packages/${p2}/claim`)).status).toBe(200);
    const ext = await admin.post(`/api/batches/packages/${p2}/extend`, { hours: 6 });
    expect(new Date(ext.body.deadlineAt).getTime() - Date.now()).toBeGreaterThan(17.9 * 3600_000);
    await recordAll(workerE, p2, 400);
    await workerE.post(`/api/w/packages/${p2}/submit`);
    expect((await admin.post(`/api/batches/packages/${p2}/void`)).status).toBe(200);
    expect((await admin.get(`/api/recordings?packageId=${p2}&status=rejected`)).body.total).toBe(2);
    expect((await workerE.get('/api/w/packages')).body.lost[0]).toMatchObject({ id: p2, outcome: 'voided' });
  });

  it('管理员调整兼职所属组织', async () => {
    await admin.post('/api/orgs', { name: '竹山组' });
    const org2 = (await admin.get('/api/orgs')).body.find((o: any) => o.name === '竹山组');
    const ws = (await admin.get('/api/workers')).body.filter((x: any) => ['13800000004', '13800000005'].includes(x.phone));
    expect((await admin.post('/api/workers/move', { ids: ws.map((x: any) => x.id), orgId: org2.id })).body).toEqual({ moved: 2 });
    expect((await admin.post('/api/workers/move', { ids: [ws[0].id], orgId: 99999 })).status).toBe(400);
    const after = (await admin.get(`/api/workers?orgId=${org2.id}`)).body;
    expect(after.map((x: any) => x.phone).sort()).toEqual(['13800000004', '13800000005']);
    expect((await workerD.post('/api/workers/move', { ids: [1], orgId: null })).status).toBe(403);
  });

  it('管理员替兼职改家乡：有进行中的包时不能改；改后能领的包跟着变', async () => {
    const ws = (await admin.get('/api/workers')).body;
    const d = ws.find((x: any) => x.phone === '13800000004');
    const e = ws.find((x: any) => x.phone === '13800000005');
    expect((await admin.patch(`/api/workers/${d.id}/home`, { homeProvince: '湖北省', homeCity: '十堰市' })).status).toBe(400);
    expect((await admin.patch('/api/workers/99999/home', { homeProvince: '湖北省', homeCity: '十堰市', homeCounty: '竹溪县' })).status).toBe(404);
    expect((await workerD.patch(`/api/workers/${d.id}/home`, { homeProvince: '湖北省', homeCity: '十堰市', homeCounty: '竹溪县' })).status).toBe(403);
    expect((await admin.patch(`/api/workers/${d.id}/home`, { homeProvince: '湖北省', homeCity: '十堰市', homeCounty: '竹溪县' })).body).toEqual({ ok: true });
    expect((await workerD.get('/api/w/me')).body.homeCounty).toBe('竹溪县');
    expect((await workerD.get('/api/w/packages')).body.available.some((p: any) => p.id === p2)).toBe(false);
    await admin.patch(`/api/workers/${d.id}/home`, { homeProvince: '湖北省', homeCity: '十堰市', homeCounty: '竹山县' });
    expect((await workerD.get('/api/w/packages')).body.available.some((p: any) => p.id === p2)).toBe(true);

    expect((await workerE.post(`/api/w/packages/${p2}/claim`)).status).toBe(200);
    const busy = await admin.patch(`/api/workers/${e.id}/home`, { homeProvince: '湖北省', homeCity: '十堰市', homeCounty: '竹溪县' });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toContain('进行中的任务包');
    expect((await workerE.post(`/api/w/packages/${p2}/release`)).status).toBe(200);
  });

  it('结算表 Excel：每人实际时长（只算审核通过的）、通过包明细；可按组织、审核通过日期筛选', async () => {
    const org2 = (await admin.get('/api/orgs')).body.find((o: any) => o.name === '竹山组');
    const sheet = async (qs: string) => {
      const r = await admin.raw(`/api/workers/settlement.xlsx${qs}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('spreadsheetml');
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(await r.arrayBuffer()) as any);
      const rows = (name: string) => {
        const out: any[][] = [];
        wb.getWorksheet(name)!.eachRow({ includeEmpty: true }, (row) => out.push((row.values as any[]).slice(1)));
        return out;
      };
      return { sum: rows('结算汇总'), packs: rows('通过的任务包明细') };
    };
    const approved = (await s.db.query<{ d: number }>(`select sum(duration_sec) as d from sy_recordings where package_id = $1 and status = 'approved'`, [p1])).rows[0].d;

    const all = await sheet(`?orgId=${org2.id}`);
    expect(all.sum[0][0]).toContain('竹山组');
    const head = all.sum[3];
    expect(head.slice(0, 3)).toEqual(['姓名', '手机号', '组织']);
    const col = (n: string) => head.indexOf(n);
    const d = all.sum.find((r) => r[1] === '13800000004')!;
    const e = all.sum.find((r) => r[1] === '13800000005')!;
    expect(d[col('实际时长（小时）')]).toBeCloseTo(approved / 3600, 3);
    expect(d[col('通过任务包数')]).toBe(1);
    expect(d[col('通过录音条数')]).toBe(3);
    expect(e[col('实际时长（小时）')]).toBe(0); // 作废的不计
    expect(all.sum.at(-1)![0]).toBe('合计 2 人');
    expect(all.packs.length).toBe(2); // 表头 + p1
    expect(all.packs[1].slice(0, 4)).toEqual(['兼职0004', '13800000004', '竹山组', '审核批次']);

    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const inRange = await sheet(`?orgId=${org2.id}&from=${today}&to=${today}`);
    expect(inRange.sum.find((r) => r[1] === '13800000004')![col('通过任务包数')]).toBe(1);
    const future = await sheet(`?orgId=${org2.id}&from=2099-01-01`);
    expect(future.sum.find((r) => r[1] === '13800000004')![col('实际时长（小时）')]).toBe(0);
    expect(future.packs.length).toBe(1);

    expect((await admin.get('/api/workers/settlement.xlsx?from=2026-13-01')).status).toBe(400);
    expect((await admin.get('/api/workers/settlement.xlsx?from=2026-12-02&to=2026-12-01')).status).toBe(400);
    expect((await workerD.get('/api/workers/settlement.xlsx')).status).toBe(403);
  });

  it('语音明细：按批次、组织、关键字筛选，分页，带合计', async () => {
    const org2 = (await admin.get('/api/orgs')).body.find((o: any) => o.name === '竹山组');
    const all = (await admin.get(`/api/recordings?batchId=${bid}&status=all&size=20`)).body;
    expect(all.size).toBe(20);
    expect(all.total).toBeGreaterThanOrEqual(3 + 3 + 1 + 2);
    const byOrg = (await admin.get(`/api/recordings?orgId=${org2.id}`)).body;
    expect(byOrg.total).toBe(3);
    expect(byOrg.sums.durationSec).toBeGreaterThan(0);
    expect(byOrg.items[0]).toMatchObject({ batchName: '审核批次', county: '竹山县', packageStatus: 'approved', orgName: '竹山组' });
    expect((await admin.get(`/api/recordings?q=${encodeURIComponent('竹山第1句')}&status=all`)).body.total).toBeGreaterThan(0);
    expect((await admin.get('/api/recordings?q=13800000004&status=approved')).body.total).toBe(3);
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    expect((await admin.get(`/api/recordings?orgId=${org2.id}&from=${today}&to=${today}`)).body.total).toBe(3);
    expect((await admin.get(`/api/recordings?orgId=${org2.id}&from=2000-01-01&to=2000-01-02`)).body.total).toBe(0);
    const page2 = (await admin.get('/api/recordings?status=all&size=20&page=2')).body;
    expect(page2.page).toBe(2);
    const f = (await admin.get(`/api/recordings/filters?batchId=${bid}`)).body;
    expect(f.regions.map((g: any) => g.county)).toEqual(['竹山县']);
  });
});

describe('重复导入与删除批次', () => {
  const form = (n: number) => {
    const f = new FormData();
    f.append('files', new Blob([countyJsonl('湖北省', '十堰市', '郧西县', n, '郧西')]), 'hubei_shiyan_yunxixian_metadata.jsonl');
    f.append('paths', JSON.stringify(['重复包/shiyan/yunxixian/hubei_shiyan_yunxixian_metadata.jsonl']));
    return f;
  };

  it('预览标出以前导入过的句子；全部重复时不建空批次；部分重复只导入新的', async () => {
    const first = await admin.post('/api/batches/import/preview', undefined, { form: form(3) });
    expect(first.body.counties[0]).toMatchObject({ sentences: 3, existing: 0 });
    const id1 = (await admin.post('/api/batches/import/commit', { token: first.body.token, name: '郧西一批' })).body.id;

    const again = await admin.post('/api/batches/import/preview', undefined, { form: form(3) });
    expect(again.body.counties[0]).toMatchObject({ existing: 3, existingBatches: ['郧西一批'] });
    const n0 = (await admin.get('/api/batches')).body.length;
    const r = await admin.post('/api/batches/import/commit', { token: again.body.token, name: '郧西重复' });
    expect(r.status).toBe(409);
    expect((await admin.get('/api/batches')).body.length).toBe(n0);

    const more = await admin.post('/api/batches/import/preview', undefined, { form: form(5) });
    expect(more.body.counties[0]).toMatchObject({ sentences: 5, existing: 3 });
    const id2 = (await admin.post('/api/batches/import/commit', { token: more.body.token, name: '郧西二批' })).body.id;
    expect((await admin.get(`/api/batches/${id2}`)).body.packages.map((p: any) => p.size)).toEqual([2]);

    // 没有录音的批次可以删除，删除后句子也没了，可以重新导入
    expect((await admin.del(`/api/batches/${id1}`)).status).toBe(200);
    expect((await admin.get(`/api/batches/${id1}`)).status).toBe(404);
    const re = await admin.post('/api/batches/import/preview', undefined, { form: form(3) });
    expect(re.body.counties[0].existing).toBe(0);
  });

  it('有录音的批次不能删除', async () => {
    expect((await admin.del(`/api/batches/${batchId}`)).status).toBe(409);
  });
});

describe('区县片区配置', () => {
  const header = '项目\t省\t市\t区县\t方言\t片区\n';
  it('粘贴片区表：已有区县改片区，没有的先建好；之后导入需求包沿用这条区县和片区', async () => {
    const text = header + [
      '春客\t湖北省\t十堰市\t竹溪县\t西南官话\t湖广片',
      '春客\t湖北\t十堰\t房县\t西南官话\t鄂北片',
      '\t湖北省\t\t\t\t',
    ].join('\n');
    const pre = await admin.post('/api/regions/areas/preview', { text });
    expect(pre.status).toBe(200);
    expect(pre.body.errors).toEqual(['第 4 行：省、区县不能为空']);
    const byCounty = Object.fromEntries(pre.body.rows.map((r: any) => [r.county, r]));
    expect(byCounty['竹溪县'].action).toBe('update');
    expect(byCounty['房县'].action).toBe('create');

    const done = await admin.post('/api/regions/areas/apply', { rows: pre.body.rows });
    expect(done.body).toMatchObject({ updated: 1, created: 1 });
    const again = await admin.post('/api/regions/areas/preview', { text });
    expect(again.body.rows.every((r: any) => r.action === 'same')).toBe(true);

    // 需求包里写的是“湖北省/十堰市/房县”，与配置里的“湖北/十堰/房县”是同一个区县
    const f = new FormData();
    f.append('files', new Blob([countyJsonl('湖北省', '十堰市', '房县', 3, '房县')]), 'hubei_shiyan_fangxian_metadata.jsonl');
    f.append('paths', JSON.stringify(['房县包/hubei_shiyan_fangxian_metadata.jsonl']));
    const p = await admin.post('/api/batches/import/preview', undefined, { form: f });
    expect((await admin.post('/api/batches/import/commit', { token: p.body.token, name: '房县批' })).status).toBe(200);
    const areas = (await admin.get('/api/regions/areas')).body.filter((r: any) => r.county === '房县');
    expect(areas).toHaveLength(1);
    expect(areas[0]).toMatchObject({ province: '湖北省', city: '十堰市', area: '鄂北片', batches: '房县批', sentences: 3 });
  });

  it('不带表头也能认；认不出时给出说明；兼职不能配置', async () => {
    const pre = await admin.post('/api/regions/areas/preview', { text: '春客\t湖北省\t宜昌市\t五峰土家族自治县\t西南官话\t湖广片' });
    expect(pre.body.rows[0]).toMatchObject({ province: '湖北省', city: '宜昌市', county: '五峰土家族自治县', area: '湖广片', action: 'create' });
    // 不带表头、省市县都写简称（黑盒测试 Q02）：命中已有的湖北省十堰市竹溪县，不新增
    const short = await admin.post('/api/regions/areas/preview', { text: '湖北\t十堰\t竹溪\t西南官话\t新片区' });
    expect(short.body.rows).toHaveLength(1);
    expect(short.body.rows[0]).toMatchObject({ county: '竹溪', area: '新片区', action: 'update', oldArea: '湖广片' });
    const bad = await admin.post('/api/regions/areas/preview', { text: 'a\tb\tc' });
    expect(bad.body.rows).toEqual([]);
    expect(bad.body.errors[0]).toContain('认不出');
    expect((await admin.post('/api/regions/areas/preview', {})).status).toBe(400);
    expect((await workerA.post('/api/regions/areas/apply', { rows: pre.body.rows })).status).toBe(403);
  });
});
