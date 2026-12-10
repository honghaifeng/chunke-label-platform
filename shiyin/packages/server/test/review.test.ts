/**
 * 任务包审核：审核权限下放（兼职审核员、qc）、从已通过打回、已导出要求 force、修改方言文本与还原、录音回放权限、兼职名单的审核开关。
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

let seed = 1000;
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
  return r;
}

async function importBatch(name: string, county: string, n: number, prefix: string, packageSize: number) {
  const f = new FormData();
  f.append('files', new Blob([countyJsonl('湖北省', '十堰市', county, n, prefix)]), 'm.jsonl');
  f.append('paths', JSON.stringify([`${name}/shiyan/x/hubei_shiyan_x_metadata.jsonl`]));
  const pre = await admin.post('/api/batches/import/preview', undefined, { form: f });
  const done = await admin.post('/api/batches/import/commit', { token: pre.body.token, name, packageSize });
  expect(done.status).toBe(200);
  await admin.post(`/api/batches/${done.body.id}/status`, { status: 'published' });
  const pkgs = (await admin.get(`/api/batches/${done.body.id}`)).body.packages.map((p: any) => p.id as number);
  return { batchId: done.body.id as number, pkgs };
}

/** 兼职领包、录完、提交，返回句子列表 */
async function claimRecordSubmit(w: Client, pkg: number) {
  expect((await w.post(`/api/w/packages/${pkg}/claim`)).status).toBe(200);
  const items = (await w.get(`/api/w/packages/${pkg}`)).body.items as any[];
  for (const it of items) await upload(w, it.sentenceId);
  expect((await w.post(`/api/w/packages/${pkg}/submit`)).status).toBe(200);
  return items;
}

let wA: Client; // 录音兼职
let wR: Client; // 兼职审核员
let wN: Client; // 普通兼职
let qc: Client;
let wAId = 0;
let wRId = 0;
let pkgs: number[] = [];
let batchId = 0;

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await admin.post('/api/orgs', { name: '审核测试组' });
  const invite = (await admin.get('/api/orgs')).body[0].inviteCode;
  wA = s.client();
  expect((await wA.post(`/api/join/${invite}/register`, PROFILE('13700000001', '竹溪县'))).status).toBe(200);
  wR = s.client();
  expect((await wR.post(`/api/join/${invite}/register`, PROFILE('13700000002', '竹山县'))).status).toBe(200);
  wN = s.client();
  expect((await wN.post(`/api/join/${invite}/register`, PROFILE('13700000003', '竹山县'))).status).toBe(200);
  wAId = (await wA.get('/api/w/me')).body.id;
  wRId = (await wR.get('/api/w/me')).body.id;
  const u = await admin.post('/api/users', { username: 'qc1', displayName: '审核员一', role: 'qc' });
  qc = s.client();
  await qc.login('qc1', u.body.tempPassword, 'QcPass12345');
  const b = await importBatch('审核批次', '竹溪县', 8, '竹溪', 4);
  batchId = b.batchId;
  pkgs = b.pkgs;
});
afterAll(async () => { await s.close(); });

describe('兼职名单：审核权限开关', () => {
  it('普通兼职调审核接口 403；只有管理员能开关', async () => {
    expect((await wR.get('/api/review/packages')).status).toBe(403);
    expect((await wN.get('/api/review/batches')).status).toBe(403);
    expect((await wR.patch(`/api/workers/${wRId}/review`, { canReview: true })).status).toBe(403);
    expect((await qc.patch(`/api/workers/${wRId}/review`, { canReview: true })).status).toBe(403);
    expect((await admin.patch(`/api/workers/${wRId}/review`, { canReview: 'yes' })).status).toBe(400);
  });

  it('管理员开启：列表带 canReview，写审计；只对兼职生效', async () => {
    const r = await admin.patch(`/api/workers/${wRId}/review`, { canReview: true });
    expect(r.status).toBe(200);
    const list = (await admin.get('/api/workers')).body as any[];
    expect(list.find((x) => x.id === wRId).canReview).toBe(true);
    expect(list.find((x) => x.id === wAId).canReview).toBe(false);
    const log = await s.db.query<{ detail: any }>(`select detail from audit_log where action = 'shiyin.worker_review' and target = $1`, [String(wRId)]);
    expect(log.rows[0].detail.canReview).toBe(true);
    // 管理员账号（id=1）不是兼职
    expect((await admin.patch('/api/workers/1/review', { canReview: true })).status).toBe(404);
  });

  it('登录 / me 返回 canReview', async () => {
    expect((await wR.get('/api/auth/me')).body.user.canReview).toBe(true);
    expect((await wN.get('/api/auth/me')).body.user.canReview).toBe(false);
    expect((await qc.get('/api/auth/me')).body.user.canReview).toBe(true);
    const c = s.client();
    expect((await c.login('13700000002', 'Worker123')).canReview).toBe(true);
    const c2 = s.client();
    expect((await c2.login('13700000003', 'Worker123')).canReview).toBe(false);
  });
});

describe('审核：列表、详情、通过、从已通过打回', () => {
  let items: any[] = [];
  let pkg = 0;

  beforeAll(async () => {
    pkg = pkgs[0];
    items = await claimRecordSubmit(wA, pkg);
  });

  it('兼职审核员能看列表、批次下拉、详情', async () => {
    const list = await wR.get(`/api/review/packages?status=submitted&batchId=${batchId}`);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].id).toBe(pkg);
    expect((await wR.get('/api/review/batches')).body).toEqual([{ id: batchId, name: '审核批次' }]);
    expect((await wR.get('/api/review/packages?status=all')).body.total).toBe(pkgs.length);
    const d = await wR.get(`/api/review/packages/${pkg}`);
    expect(d.status).toBe(200);
    expect(d.body.package.batchName).toBe('审核批次');
    expect(d.body.exported).toBe(0);
    const it0 = d.body.items[0];
    expect(it0.rawTranscript).toBe('竹溪第1句方言。');
    expect(it0.transcript).toBe('竹溪第1句方言。');
    expect(it0.transcriptEdited).toBe(false);
    expect(it0.reviewTags).toBeNull();
    // 正字表函数还没实现（或出错）时不影响详情
    expect(Array.isArray(it0.hints)).toBe(true);
    expect((await wR.get(`/api/review/packages/${pkg}/orthography?q=你`)).body).toEqual([]);
    expect((await wR.get('/api/review/packages/abc')).status).toBe(400);
    expect((await wR.get('/api/review/packages/999999')).status).toBe(404);
  });

  it('普通兼职审核接口一律 403', async () => {
    expect((await wN.post('/api/review/packages/approve', { ids: [pkg] })).status).toBe(403);
    expect((await wN.post(`/api/review/packages/${pkg}/return`, { note: 'x' })).status).toBe(403);
    expect((await wN.get(`/api/review/packages/${pkg}`)).status).toBe(403);
  });

  it('兼职审核员通过', async () => {
    const r = await wR.post('/api/review/packages/approve', { ids: [pkg] });
    expect(r.status).toBe(200);
    expect(r.body.approved).toBe(1);
    expect((await wR.post('/api/review/packages/approve', { ids: [pkg] })).status).toBe(409);
    expect((await wR.get('/api/review/packages?status=approved')).body.items.map((x: any) => x.id)).toContain(pkg);
  });

  it('从已通过打回：勾选的录音 rejected、句子 available，其余回到 pending_review；claim 重新打开；标签写入', async () => {
    const before = (await s.db.query<{ id: string; sentence_id: number }>(`select id, sentence_id from sy_recordings where package_id = $1 and status = 'approved'`, [pkg])).rows;
    expect(before.length).toBe(4);
    const target = items[1].sentenceId;
    const r = await wR.post(`/api/review/packages/${pkg}/return`, {
      sentenceIds: [target], note: '第二句有杂音', tags: { [target]: ['有噪音', '乱写的标签', '听不清'] },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rejected: 1, from: 'approved', exported: 0 });

    const p = (await s.db.query<{ status: string; claimed_by: number; returned_count: number; review_note: string }>(
      'select status, claimed_by, returned_count, review_note from sy_packages where id = $1', [pkg])).rows[0];
    expect(p).toMatchObject({ status: 'claimed', claimed_by: wAId, returned_count: 1, review_note: '第二句有杂音' });
    const recs = (await s.db.query<{ sentence_id: number; status: string; review_tags: string[] | null }>(
      'select sentence_id, status, review_tags from sy_recordings where package_id = $1', [pkg])).rows;
    const rejected = recs.filter((x) => x.status === 'rejected');
    expect(rejected.length).toBe(1);
    expect(rejected[0].sentence_id).toBe(target);
    expect(rejected[0].review_tags).toEqual(['有噪音', '听不清']);
    expect(recs.filter((x) => x.status === 'pending_review').length).toBe(3);
    const sen = (await s.db.query<{ id: number; status: string }>('select id, status from sy_sentences where package_id = $1', [pkg])).rows;
    expect(sen.find((x) => x.id === target)!.status).toBe('available');
    expect(sen.filter((x) => x.status === 'done').length).toBe(3);
    const claims = (await s.db.query<{ ended_at: Date | null; outcome: string | null }>('select ended_at, outcome from sy_package_claims where package_id = $1', [pkg])).rows;
    expect(claims.length).toBe(1);
    expect(claims[0]).toEqual({ ended_at: null, outcome: null });
    const log = (await s.db.query<{ detail: any }>(`select detail from audit_log where action = 'shiyin.package_return' and target = $1`, [String(pkg)])).rows[0];
    expect(log.detail.from).toBe('approved');
  });

  it('原兼职看到退回原因，重录后能重新提交，再次通过', async () => {
    const d = (await wA.get(`/api/w/packages/${pkg}`)).body;
    expect(d.package.status).toBe('claimed');
    expect(d.package.reviewNote).toBe('第二句有杂音');
    const back = d.items.find((x: any) => x.status === 'available');
    expect(back.reviewTags).toEqual(['有噪音', '听不清']);
    expect(d.items.filter((x: any) => x.reviewTags === null).length).toBe(3);
    await upload(wA, back.sentenceId);
    // 重录后这句不再显示退回原因
    expect((await wA.get(`/api/w/packages/${pkg}`)).body.items.every((x: any) => x.reviewTags === null)).toBe(true);
    expect((await wA.post(`/api/w/packages/${pkg}/submit`)).status).toBe(200);
    expect((await qc.post('/api/review/packages/approve', { ids: [pkg] })).body.approved).toBe(1);
    const n = (await s.db.query<{ n: number }>(`select count(*) as n from sy_recordings where package_id = $1 and status = 'approved'`, [pkg])).rows[0].n;
    expect(n).toBe(4);
    const claims = (await s.db.query<{ outcome: string }>('select outcome from sy_package_claims where package_id = $1', [pkg])).rows;
    expect(claims).toEqual([{ outcome: 'approved' }]);
  });

  it('包里有已导出的录音：不带 force 返回 409 exported，带 force 才打回', async () => {
    await s.db.query(`update sy_recordings set exported_at = now() where package_id = $1 and status = 'approved'`, [pkg]);
    const d = await qc.get(`/api/review/packages/${pkg}`);
    expect(d.body.exported).toBe(4);
    const r1 = await qc.post(`/api/review/packages/${pkg}/return`, { sentenceIds: [items[0].sentenceId], note: '' });
    expect(r1.status).toBe(409);
    expect(r1.body).toMatchObject({ code: 'exported', exported: 4 });
    expect((await s.db.query<{ status: string }>('select status from sy_packages where id = $1', [pkg])).rows[0].status).toBe('approved');
    const r2 = await qc.post(`/api/review/packages/${pkg}/return`, { sentenceIds: [items[0].sentenceId], note: '', force: true });
    expect(r2.status).toBe(200);
    expect(r2.body).toMatchObject({ rejected: 1, from: 'approved', exported: 4 });
  });

  it('原兼职已停用：拒绝打回，提示作废重发', async () => {
    // 先让兼职 A 重录提交，再通过
    const d = (await wA.get(`/api/w/packages/${pkg}`)).body;
    for (const it of d.items.filter((x: any) => x.status === 'available')) await upload(wA, it.sentenceId);
    expect((await wA.post(`/api/w/packages/${pkg}/submit`)).status).toBe(200);
    expect((await admin.post('/api/batches/packages/approve', { ids: [pkg] })).status).toBe(200);
    expect((await admin.patch(`/api/users/${wAId}`, { active: false })).status).toBe(200);
    const r = await admin.post(`/api/batches/packages/${pkg}/return`, { note: '重录', force: true });
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('作废重发');
    await admin.patch(`/api/users/${wAId}`, { active: true });
  });
});

describe('修改方言文本', () => {
  let rec = '';
  let pkg = 0;
  beforeAll(async () => {
    pkg = pkgs[1];
    await wA.login('13700000001', 'Worker123');
    await claimRecordSubmit(wA, pkg);
    rec = (await wR.get(`/api/review/packages/${pkg}`)).body.items[0].recordingId;
  });

  it('改文本：写 transcript、editor、时间，返回 lint 结果和审计', async () => {
    const r = await wR.patch(`/api/review/recordings/${rec}`, { transcript: '竹溪第一句方言,' });
    expect(r.status).toBe(200);
    expect(r.body.transcript).toBe('竹溪第一句方言,');
    expect(r.body.edited).toBe(true);
    expect(r.body.issues.some((i: any) => i.code === 'half_punct')).toBe(true);
    const it0 = (await wR.get(`/api/review/packages/${pkg}`)).body.items[0];
    expect(it0.transcript).toBe('竹溪第一句方言,');
    expect(it0.transcriptEdited).toBe(true);
    expect(it0.transcriptEditorName).toBe('兼职0002');
    expect(it0.transcriptEditedAt).toBeTruthy();
    expect(it0.rawTranscript).toBe('竹溪第5句方言。');
    const log = (await s.db.query<{ user_id: number; detail: any }>(`select actor_id as user_id, detail from audit_log where action = 'shiyin.transcript_edit' and target = $1`, [rec])).rows[0];
    expect(log.user_id).toBe(wRId);
    expect(log.detail.to).toBe('竹溪第一句方言,');
  });

  it('空文本 400；非法 id 400；不存在 404；普通兼职 403', async () => {
    expect((await wR.patch(`/api/review/recordings/${rec}`, { transcript: '  ' })).status).toBe(400);
    expect((await wR.patch('/api/review/recordings/abc', { transcript: '好。' })).status).toBe(400);
    expect((await wR.patch(`/api/review/recordings/${randomUUID()}`, { transcript: '好。' })).status).toBe(404);
    expect((await wN.patch(`/api/review/recordings/${rec}`, { transcript: '好。' })).status).toBe(403);
  });

  it('还原原文：恢复甲方方言原文，清空修改记录', async () => {
    const r = await qc.patch(`/api/review/recordings/${rec}`, { revert: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ transcript: '竹溪第5句方言。', edited: false, issues: [] });
    const row = (await s.db.query<{ transcript: string; transcript_edited_by: number | null; transcript_edited_at: Date | null }>(
      'select transcript, transcript_edited_by, transcript_edited_at from sy_recordings where id = $1', [rec])).rows[0];
    expect(row).toEqual({ transcript: '竹溪第5句方言。', transcript_edited_by: null, transcript_edited_at: null });
    expect((await s.db.query(`select 1 from audit_log where action = 'shiyin.transcript_revert' and target = $1`, [rec])).rows.length).toBe(1);
  });

  it('作废：审核员能作废待审核的包', async () => {
    expect((await wR.post(`/api/review/packages/${pkg}/void`)).status).toBe(200);
    expect((await wR.post(`/api/review/packages/${pkg}/void`)).status).toBe(409);
    // 作废后录音 rejected，不能再改文本
    expect((await wR.patch(`/api/review/recordings/${rec}`, { transcript: '好。' })).status).toBe(409);
  });
});

describe('录音回放权限', () => {
  it('管理员、qc、兼职审核员能听别人的录音；普通兼职只能听自己的', async () => {
    const rec = (await s.db.query<{ id: string }>('select id from sy_recordings where recorder_id = $1 limit 1', [wAId])).rows[0].id;
    expect((await admin.raw(`/api/recordings/${rec}/audio`)).status).toBe(200);
    expect((await qc.raw(`/api/recordings/${rec}/audio`)).status).toBe(200);
    expect((await wR.raw(`/api/recordings/${rec}/audio`)).status).toBe(200);
    expect((await wA.raw(`/api/recordings/${rec}/audio`)).status).toBe(200);
    expect((await wN.raw(`/api/recordings/${rec}/audio`)).status).toBe(404);
    // 关掉审核权限后立刻失效
    await admin.patch(`/api/workers/${wRId}/review`, { canReview: false });
    expect((await wR.raw(`/api/recordings/${rec}/audio`)).status).toBe(404);
    expect((await wR.get('/api/review/packages')).status).toBe(403);
  });
});

describe('审核进度自动保存', () => {
  it('存进度后换人打开也能接着审；普通兼职不能存；通过后不再带出', async () => {
    const b = await importBatch('进度批次', '竹溪县', 4, '进度', 4);
    const pkg = b.pkgs[0];
    await claimRecordSubmit(wA, pkg);
    const ids = ((await qc.get(`/api/review/packages/${pkg}`)).body.items as Array<{ id: number }>).map((i) => i.id);
    expect((await qc.get(`/api/review/packages/${pkg}/draft`)).body).toBeNull();
    const body = { marked: [ids[1], 999999], tags: { [ids[1]]: ['杂音', 1] }, note: '第二句有杂音', listened: [ids[0], ids[1]], curId: ids[2] };
    expect((await qc.post(`/api/review/packages/${pkg}/draft`, body)).status).toBe(200);
    expect((await wN.post(`/api/review/packages/${pkg}/draft`, body)).status).toBe(403);
    expect((await qc.post('/api/review/packages/999999/draft', body)).status).toBe(404);
    const d = (await admin.get(`/api/review/packages/${pkg}/draft`)).body;
    expect(d.byName).toBe('审核员一');
    expect(d.data).toMatchObject({ marked: [ids[1], 999999], tags: { [ids[1]]: ['杂音'] }, note: '第二句有杂音', listened: [ids[0], ids[1]], curId: ids[2] });
    expect((await qc.post('/api/review/packages/approve', { ids: [pkg], force: true })).status).toBe(200);
    expect((await qc.get(`/api/review/packages/${pkg}/draft`)).body).toBeNull();
    // 已通过的包上重新标记（准备打回）：进度照样保存
    expect((await qc.post(`/api/review/packages/${pkg}/draft`, { ...body, marked: [ids[0]] })).status).toBe(200);
    expect((await qc.get(`/api/review/packages/${pkg}/draft`)).body.data.marked).toEqual([ids[0]]);
  });
});
