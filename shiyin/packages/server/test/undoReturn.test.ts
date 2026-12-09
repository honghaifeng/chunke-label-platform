/**
 * 撤销打回（审核误触）：待审核 / 已通过打回后恢复；兼职已重录时不能撤；老的打回记录（没记原提交时间）也能撤。
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processRecording } from '@shiyin/shared';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;
type Client = ReturnType<typeof s.client>;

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

const PROFILE = (phone: string, county: string) => ({
  phone, password: 'Worker123', displayName: `兼职${phone.slice(-4)}`, gender: 'female', age: 45, occupation: '上班族',
  homeProvince: '湖北省', homeCity: '十堰市', homeCounty: county,
  longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true,
});

let seed = 9000;
async function upload(c: Client, sentenceId: number) {
  const p = goodWav(seed++);
  const f = new FormData();
  f.append('meta', JSON.stringify({
    id: randomUUID(), sentenceId, speakerId: 0, transcript: 'ignored', noiseScene: '无', forced: false,
    clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: {},
  }));
  f.append('wav', new Blob([p.wav as BlobPart]), 'a.wav');
  const r = await c.post('/api/recordings', undefined, { form: f });
  expect(r.status).toBe(200);
}

/** tag：同一区县的句子不能重复导入，不同批次用不同 tag 区分 */
async function importBatch(name: string, counties: string[], n: number, packageSize: number, phase?: string, tag = '') {
  const f = new FormData();
  const paths: string[] = [];
  counties.forEach((k, i) => {
    f.append('files', new Blob([countyJsonl('湖北省', '十堰市', k, n, k.slice(0, 2) + tag)]), `m${i}.jsonl`);
    paths.push(`${name}/shiyan/c${i}/hubei_shiyan_c${i}_metadata.jsonl`);
  });
  f.append('paths', JSON.stringify(paths));
  const pre = await admin.post('/api/batches/import/preview', undefined, { form: f });
  expect(pre.status).toBe(200);
  const done = await admin.post('/api/batches/import/commit', { token: pre.body.token, name, packageSize, ...(phase ? { phase } : {}) });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  await admin.post(`/api/batches/${done.body.id}/status`, { status: 'published' });
  return done.body.id as number;
}

const detail = async (batchId: number) => (await admin.get(`/api/batches/${batchId}`)).body;

async function claimRecordSubmit(w: Client, pkg: number) {
  const c = await w.post(`/api/w/packages/${pkg}/claim`);
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  const items = (await w.get(`/api/w/packages/${pkg}`)).body.items as any[];
  for (const it of items) await upload(w, it.sentenceId);
  expect((await w.post(`/api/w/packages/${pkg}/submit`)).status).toBe(200);
}

let invite = '';
let phoneSeq = 0;
async function worker(county: string): Promise<Client> {
  const w = s.client();
  const r = await w.post(`/api/join/${invite}/register`, PROFILE(`1370000${String(++phoneSeq).padStart(4, '0')}`, county));
  expect(r.status).toBe(200);
  return w;
}

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await admin.post('/api/orgs', { name: '撤销打回' });
  invite = (await admin.get('/api/orgs')).body[0].inviteCode;
});
afterAll(async () => { await s.close(); });

const pkgOf = async (pid: number) => (await admin.get(`/api/batches/packages/${pid}`)).body;

describe('撤销打回', () => {
  it('从待审核打回：撤销后回到待审核，原提交时间、录音都恢复，兼职端不再显示退回', async () => {
    const batchId = await importBatch('撤销待审', ['竹山县'], 3, 3);
    const pid = (await detail(batchId)).packages[0].id;
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pid);
    const before = await pkgOf(pid);
    const ids = before.items.map((x: any) => x.id);
    const recs = before.items.map((x: any) => x.recordingId);
    expect((await admin.post(`/api/review/packages/${pid}/return`, { sentenceIds: ids.slice(0, 2), note: '误点', tags: { [ids[0]]: ['听不清'] } })).status).toBe(200);
    const info = (await admin.get(`/api/review/packages/${pid}/undo-return`)).body;
    expect(info).toMatchObject({ ok: true, from: 'submitted', restore: 2, newRecordings: 0 });
    const list = (await admin.get('/api/review/packages?status=claimed')).body.items.find((x: any) => x.id === pid);
    expect(list.newSinceReturn).toBe(0);

    const u = await admin.post(`/api/review/packages/${pid}/undo-return`);
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    const after = await pkgOf(pid);
    expect(after.package.status).toBe('submitted');
    expect(new Date(after.package.submittedAt).getTime()).toBe(new Date(before.package.submittedAt).getTime());
    expect(after.package.returnedCount).toBe(0);
    expect(after.package.reviewNote).toBeNull();
    expect(after.items.map((x: any) => x.status)).toEqual(['done', 'done', 'done']);
    expect(after.items.map((x: any) => x.recordingId)).toEqual(recs);
    const rv = (await admin.get(`/api/review/packages/${pid}`)).body.items as any[];
    expect(rv.every((x) => x.recordingStatus === 'pending_review')).toBe(true);
    const wp = (await w.get(`/api/w/packages/${pid}`)).body;
    expect(wp.package.status).toBe('submitted');
    expect(wp.items.every((x: any) => !x.reviewTags?.length)).toBe(true);
    // 再撤一次：不在打回中
    const again = await admin.post(`/api/review/packages/${pid}/undo-return`);
    expect(again.status).toBe(409);
    expect(again.body.error).toContain('不在“打回重录中”');
    // 撤销后照常能通过
    expect((await admin.post('/api/review/packages/approve', { ids: [pid] })).status).toBe(200);
  });

  it('从已通过打回：撤销后回到已通过，录音全部恢复已通过，领取记录重新结束', async () => {
    const batchId = await importBatch('撤销已通过', ['竹山县'], 2, 2, undefined, '乙');
    const pid = (await detail(batchId)).packages[0].id;
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pid);
    expect((await admin.post('/api/review/packages/approve', { ids: [pid] })).status).toBe(200);
    const ids = (await pkgOf(pid)).items.map((x: any) => x.id);
    expect((await admin.post(`/api/review/packages/${pid}/return`, { sentenceIds: [ids[1]], note: '点错了' })).status).toBe(200);
    expect((await admin.get(`/api/review/packages/${pid}/undo-return`)).body).toMatchObject({ ok: true, from: 'approved', restore: 1 });
    expect((await admin.post(`/api/review/packages/${pid}/undo-return`)).status).toBe(200);
    const after = await pkgOf(pid);
    expect(after.package.status).toBe('approved');
    expect(after.package.reviewedAt).toBeTruthy();
    expect(after.items.every((x: any) => x.status === 'done')).toBe(true);
    const rv = (await admin.get(`/api/review/packages/${pid}`)).body.items as any[];
    expect(rv.every((x) => x.recordingStatus === 'approved')).toBe(true);
    expect(after.claims.at(-1)).toMatchObject({ outcome: 'approved' });
    expect(after.claims.at(-1).endedAt).toBeTruthy();
    const log = await s.db.query<{ detail: any }>(`select detail from audit_log where action = 'shiyin.package_return_undo' and target = $1`, [String(pid)]);
    expect(log.rows[0].detail).toMatchObject({ from: 'approved', restored: 1 });
  });

  it('兼职打回后已重录：不能撤销', async () => {
    const batchId = await importBatch('撤销已重录', ['竹山县'], 2, 2, undefined, '丙');
    const pid = (await detail(batchId)).packages[0].id;
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pid);
    const ids = (await pkgOf(pid)).items.map((x: any) => x.id);
    expect((await admin.post(`/api/review/packages/${pid}/return`, { sentenceIds: [ids[0]], note: '重录' })).status).toBe(200);
    await upload(w, ids[0]);
    const info = (await admin.get(`/api/review/packages/${pid}/undo-return`)).body;
    expect(info.ok).toBe(false);
    expect(info.newRecordings).toBe(1);
    const u = await admin.post(`/api/review/packages/${pid}/undo-return`);
    expect(u.status).toBe(409);
    expect(u.body.error).toContain('已经重录了 1 条');
    expect((await pkgOf(pid)).package.status).toBe('claimed');
    const list = (await admin.get('/api/review/packages?status=claimed')).body.items.find((x: any) => x.id === pid);
    expect(list.newSinceReturn).toBe(1);
  });

  it('上线前的打回（审计里没记原提交时间）也能撤销，提交时间用打回时间代替', async () => {
    const batchId = await importBatch('撤销老记录', ['竹山县'], 2, 2, undefined, '丁');
    const pid = (await detail(batchId)).packages[0].id;
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pid);
    const ids = (await pkgOf(pid)).items.map((x: any) => x.id);
    expect((await admin.post(`/api/review/packages/${pid}/return`, { sentenceIds: [ids[0]], note: '老记录' })).status).toBe(200);
    await s.db.query(`update audit_log set detail = json_remove(detail, '$.submittedAt', '$.reviewedAt', '$.reviewedBy') where action = 'shiyin.package_return' and target = $1`, [String(pid)]);
    const returnedAt = (await pkgOf(pid)).package.reviewedAt;
    expect((await admin.post(`/api/review/packages/${pid}/undo-return`)).status).toBe(200);
    const after = await pkgOf(pid);
    expect(after.package.status).toBe('submitted');
    expect(new Date(after.package.submittedAt).getTime()).toBe(new Date(returnedAt).getTime());
  });


  it('更早版本的打回（审计里没有 from，只写备注没勾句子）：按待审核恢复', async () => {
    const batchId = await importBatch('撤销很早的记录', ['竹山县'], 2, 2, undefined, '己');
    const pid = (await detail(batchId)).packages[0].id;
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pid);
    expect((await admin.post(`/api/review/packages/${pid}/return`, { sentenceIds: [], note: '只写备注' })).status).toBe(200);
    await s.db.query(`update audit_log set detail = '{"sentences":0,"note":"只写备注"}' where action = 'shiyin.package_return' and target = $1`, [String(pid)]);
    expect((await admin.get(`/api/review/packages/${pid}/undo-return`)).body).toMatchObject({ ok: true, from: 'submitted', restore: 0 });
    expect((await admin.post(`/api/review/packages/${pid}/undo-return`)).status).toBe(200);
    expect((await pkgOf(pid)).package.status).toBe('submitted');
  });

  it('兼职不能调撤销接口；没打回过的包不能撤', async () => {
    const batchId = await importBatch('撤销权限', ['竹山县'], 2, 2, undefined, '戊');
    const pid = (await detail(batchId)).packages[0].id;
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pid);
    expect((await w.post(`/api/review/packages/${pid}/undo-return`)).status).toBe(403);
    const u = await admin.post(`/api/review/packages/${pid}/undo-return`);
    expect(u.status).toBe(409);
  });
});

describe('退回后再提交：审核页标出退回后重录的句子', () => {
  it('退回 2 句、重录后再提交：这 2 句 redone，带退回次数和原因；通过后不再标', async () => {
    const batchId = await importBatch('退回重录标记', ['竹山县'], 4, 4, undefined, '庚');
    const pid = (await detail(batchId)).packages[0].id;
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pid);
    const first = (await admin.get(`/api/review/packages/${pid}`)).body.items as any[];
    expect(first.every((x) => !x.redone && x.rejectedTimes === 0)).toBe(true);
    const ids = first.map((x) => x.id);
    expect((await admin.post(`/api/review/packages/${pid}/return`, { sentenceIds: ids.slice(0, 2), note: '两句重录', tags: { [ids[0]]: ['听不清'] } })).status).toBe(200);

    // 退回后、还没重录：退回句显示退回过 1 次，未录
    const mid = (await admin.get(`/api/review/packages/${pid}`)).body.items as any[];
    expect(mid.map((x) => x.rejectedTimes)).toEqual([1, 1, 0, 0]);
    expect(mid[0].lastRejectTags).toEqual(['听不清']);
    expect(mid.slice(0, 2).every((x) => !x.recordingId && !x.redone)).toBe(true);

    await new Promise((r) => setTimeout(r, 20));
    for (const sid of ids.slice(0, 2)) await upload(w, sid);
    expect((await w.post(`/api/w/packages/${pid}/submit`)).status).toBe(200);
    const again = (await admin.get(`/api/review/packages/${pid}`)).body.items as any[];
    expect(again.map((x) => x.redone)).toEqual([true, true, false, false]);
    expect(again.map((x) => x.rejectedTimes)).toEqual([1, 1, 0, 0]);

    expect((await admin.post('/api/review/packages/approve', { ids: [pid] })).status).toBe(200);
    const done = (await admin.get(`/api/review/packages/${pid}`)).body.items as any[];
    expect(done.every((x) => !x.redone)).toBe(true);
  });
});
