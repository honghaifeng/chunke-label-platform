/**
 * 第 9 轮：导出 zip 自动清理、包列表参考时长与方言文本正确率（审核通过 95% 校验）、批次整体重分、
 * 兼职正式时长上限、打回不计时、导出按区县 / 返修序号、交付日报、正字修改记录、导入默认正式。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { diffText, processRecording, textAccuracy } from '@shiyin/shared';
import { purgeExports } from '../src/export/cleanup';
import { expireOverdue } from '../src/packageLife';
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

let seed = 5000;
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
  const r = await w.post(`/api/join/${invite}/register`, PROFILE(`1360000${String(++phoneSeq).padStart(4, '0')}`, county));
  expect(r.status).toBe(200);
  return w;
}

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await admin.post('/api/orgs', { name: '第九轮' });
  invite = (await admin.get('/api/orgs')).body[0].inviteCode;
});
afterAll(async () => { await s.close(); });

describe('方言文本逐字比对', () => {
  it('忽略标点空格；删、改、增都算错；正确率按原文字数', () => {
    expect(diffText('你们 去哪里？', '你们去哪里')).toMatchObject({ chars: 5, errors: 0 });
    const d = diffText('我们去街上耍。', '我去街上玩儿');
    expect(d.chars).toBe(6);
    expect(d.deleted).toEqual(['们']);
    // “耍”→“玩儿”：一处改字 + 一处新增（对齐方式不唯一，只看个数）
    expect(d.replaced.length).toBe(1);
    expect(d.inserted.length).toBe(1);
    expect(d.errors).toBe(3);
    expect(textAccuracy(6, 3)).toBe(0.5);
    expect(textAccuracy(0, 0)).toBe(1);
    expect(textAccuracy(2, 5)).toBe(0);
    // 生僻字（代理对）按一个字算
    expect(diffText('𠮷好', '好')).toMatchObject({ chars: 2, errors: 1, deleted: ['𠮷'] });
  });
});

describe('导入默认正式', () => {
  it('不传阶段时批次是“正式”，明确传试录才是试录', async () => {
    const a = await importBatch('默认阶段', ['竹溪县'], 2, 10);
    expect((await detail(a)).batch.phase).toBe('正式');
    const b = await importBatch('试录阶段', ['竹溪县'], 2, 10, '试录', '乙');
    expect((await detail(b)).batch.phase).toBe('试录');
  });
});

describe('包列表参考时长、正确率与审核通过 95% 校验；正字修改记录', () => {
  let batchId = 0;
  let pkg = 0;
  it('列表有总参考时长；改字后显示总字数、错字数、正确率，低于 95% 拦下，force 放行', async () => {
    batchId = await importBatch('正确率批次', ['竹山县'], 4, 4);
    const d = await detail(batchId);
    pkg = d.packages[0].id;
    expect(d.packages[0].refSec).toBeGreaterThan(0);
    expect(d.packages[0].textAccuracy).toBeNull(); // 还没录
    const w = await worker('竹山县');
    await claimRecordSubmit(w, pkg);
    let p = (await detail(batchId)).packages[0];
    expect(p.textChars).toBe(4 * 7); // “竹山第N句方言”7 个字，标点不计
    expect(p.textErrors).toBe(0);
    expect(p.textAccuracy).toBe(1);

    const items = (await admin.get(`/api/review/packages/${pkg}`)).body.items as any[];
    // 第一句删掉“方言”两个字（甲方允许剔除无法识别的字）
    expect((await admin.patch(`/api/review/recordings/${items[0].recordingId}`, { transcript: '竹山第1句。' })).status).toBe(200);
    p = (await detail(batchId)).packages[0];
    expect(p.textErrors).toBe(2);
    expect(p.textAccuracy).toBeCloseTo(26 / 28, 5);
    const rl = (await admin.get('/api/review/packages?status=submitted')).body.items.find((x: any) => x.id === pkg);
    expect(rl).toMatchObject({ textChars: 28, textErrors: 2 });
    expect(rl.refSec).toBeGreaterThan(0);

    const blocked = await admin.post('/api/review/packages/approve', { ids: [pkg] });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('accuracy');
    expect(blocked.body.low[0]).toMatchObject({ id: pkg, textErrors: 2, textChars: 28 });
    expect((await detail(batchId)).packages[0].status).toBe('submitted');
    const ok = await admin.post('/api/review/packages/approve', { ids: [pkg], force: true });
    expect(ok.status).toBe(200);
    expect((await detail(batchId)).packages[0].status).toBe('approved');
  });

  it('正字修改记录 xlsx：逐句列出剔除的字，并按字汇总', async () => {
    const r = await admin.raw(`/api/batches/${batchId}/text-changes.xlsx`);
    expect(r.status).toBe(200);
    expect(decodeURIComponent(r.headers.get('content-disposition') ?? '')).toContain('正确率批次_正字修改记录.xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await r.arrayBuffer()) as never);
    const ws = wb.getWorksheet('正字修改记录')!;
    expect(ws.rowCount).toBe(2);
    const row = ws.getRow(2).values as unknown[];
    expect(row).toContain('竹山第1句方言。');
    expect(row).toContain('竹山第1句。');
    expect(row).toContain('方 言');
    const sum = wb.getWorksheet('剔除字汇总')!;
    expect(sum.rowCount).toBe(3);
  });
});

describe('打回的包不计时', () => {
  it('打回后没有截止时间，过了原期限也不会被释放；延期接口提示不用延期', async () => {
    const batchId = await importBatch('打回不计时', ['房县'], 2, 2);
    const pkg = (await detail(batchId)).packages[0].id;
    const w = await worker('房县');
    await claimRecordSubmit(w, pkg);
    const items = (await admin.get(`/api/review/packages/${pkg}`)).body.items as any[];
    const ret = await admin.post(`/api/review/packages/${pkg}/return`, { sentenceIds: [items[0].id], note: '第一句重录', tags: { [items[0].id]: ['听不清'] } });
    expect(ret.status).toBe(200);
    let p = (await detail(batchId)).packages[0];
    expect(p.status).toBe('claimed');
    expect(p.deadlineAt).toBeNull();
    // 模拟过了很久：超时释放扫不到它
    await s.db.query(`update sy_packages set claimed_at = ts_add(now(), -3 * 86400) where id = $1`, [pkg]);
    await expireOverdue(s.db);
    p = (await detail(batchId)).packages[0];
    expect(p.status).toBe('claimed');
    const ext = await admin.post(`/api/batches/packages/${pkg}/extend`, { hours: 2 });
    expect(ext.status).toBe(409);
    expect(ext.body.error).toContain('不用延期');
    // 兼职端：只需重录被勾的那句，能看到退回原因
    const wp = (await w.get(`/api/w/packages/${pkg}`)).body;
    expect(wp.package.reviewNote).toBe('第一句重录');
    expect(wp.package.deadlineAt).toBeNull();
    const todo = wp.items.filter((x: any) => x.status !== 'done');
    expect(todo.length).toBe(1);
    expect(todo[0].reviewTags).toEqual(['听不清']);
    await upload(w, todo[0].sentenceId);
    expect((await w.post(`/api/w/packages/${pkg}/submit`)).status).toBe(200);
  });
});

describe('批次整体重分', () => {
  it('只重分没人领过的包，按原顺序每包 N 句，保留的包不动，批次每包句数更新', async () => {
    const batchId = await importBatch('重分批次', ['郧西县', '丹江口市'], 10, 3);
    let d = await detail(batchId);
    expect(d.packages.length).toBe(8); // 每县 3+3+3+1
    const first = d.packages.find((p: any) => p.county === '郧西县' && p.seq === 1);
    const w = await worker('郧西县');
    expect((await w.post(`/api/w/packages/${first.id}/claim`)).status).toBe(200);
    expect((await admin.post(`/api/batches/${batchId}/resplit`, { size: 0 })).status).toBe(400);
    const r = await admin.post(`/api/batches/${batchId}/resplit`, { size: 5 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ removed: 7, regions: 2, sentences: 17 });
    d = await detail(batchId);
    expect(d.batch.packageSize).toBe(5);
    const yx = d.packages.filter((p: any) => p.county === '郧西县');
    // 领走的第 1 包原样保留，剩下 7 句切成 5 + 2，编号接在后面
    expect(yx.map((p: any) => [p.seq, p.size, p.status])).toEqual([[1, 3, 'claimed'], [2, 5, 'open'], [3, 2, 'open']]);
    const dj = d.packages.filter((p: any) => p.county === '丹江口市');
    expect(dj.map((p: any) => p.size)).toEqual([5, 5]);
    // 句子顺序不乱：丹江口第 1 包是原来的第 1～5 句
    const pd = (await admin.get(`/api/batches/packages/${dj[0].id}`)).body;
    const texts = (pd.sentences ?? pd.items).map((x: any) => x.textDialect);
    expect(texts).toEqual([1, 2, 3, 4, 5].map((i) => `丹江第${i}句方言。`));
    // 新包沿用发布状态（原来都已发布）
    expect(dj.every((p: any) => p.published)).toBe(true);
  });
});

describe('兼职正式时长上限', () => {
  it('参考时长会超过上限就不能领，提示剩余；试录不受限；/me 返回额度', async () => {
    const cap = s.config.maxWorkerFormalSec;
    try {
      const formal = await importBatch('上限正式', ['竹溪县'], 6, 3, undefined, '丙');
      const trial = await importBatch('上限试录', ['竹溪县'], 3, 3, '试录', '丁');
      const pk = (await detail(formal)).packages.map((p: any) => p);
      const w = await worker('竹溪县');
      // 第一包录完提交，有效发声约 3×5 秒
      await claimRecordSubmit(w, pk[0].id);
      const me = (await w.get('/api/w/me')).body.quota;
      expect(me.usedSec).toBeGreaterThan(10);
      // 把上限设成：已用 + 一点点，比第二个包的参考时长少
      s.config.maxWorkerFormalSec = Math.ceil(me.usedSec) + 1;
      const r = await w.post(`/api/w/packages/${pk[1].id}/claim`);
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/还剩 .*不能领/);
      const list = (await w.get('/api/w/packages')).body;
      expect(list.quota.remainingSec).toBeLessThan(2.01);
      expect(list.available.find((p: any) => p.id === pk[1].id).refSec).toBeGreaterThan(1);
      // 试录批次不算
      const tp = (await detail(trial)).packages[0].id;
      expect((await w.post(`/api/w/packages/${tp}/claim`)).status).toBe(200);
      // 兼职名单显示正式已用和上限
      const row = (await admin.get('/api/workers')).body.find((x: any) => x.phone === PROFILE(`1360000${String(phoneSeq).padStart(4, '0')}`, '').phone);
      expect(row.formalUsedSec).toBeCloseTo(me.usedSec, 3);
      expect(row.formalCapSec).toBe(s.config.maxWorkerFormalSec);
    } finally {
      s.config.maxWorkerFormalSec = cap;
    }
  });
});

describe('导出：按区县、返修序号、日报、zip 自动清理', () => {
  let batchId = 0;
  let regionA = 0;
  it('只导出选中的区县；日期分区可写返修序号 _N', async () => {
    batchId = await importBatch('分区县导出', ['竹溪县', '竹山县'], 2, 2, undefined, '戊');
    const d = await detail(batchId);
    for (const p of d.packages) {
      const w = await worker(p.county);
      await claimRecordSubmit(w, p.id);
    }
    expect((await admin.post('/api/review/packages/approve', { ids: d.packages.map((p: any) => p.id) })).status).toBe(200);
    regionA = d.packages.find((p: any) => p.county === '竹溪县').regionId;
    const bad = await admin.get(`/api/batches/${batchId}/export/preview?supplier=hangzhouchunke&dsDate=20261015_0`);
    expect(bad.status).toBe(400);
    const pv = await admin.get(`/api/batches/${batchId}/export/preview?supplier=hangzhouchunke&dsDate=20261015_1&regionIds=${regionA}&onlyNew=false`);
    expect(pv.status).toBe(200);
    expect(pv.body.counties.map((c: any) => c.name)).toEqual(['湖北省十堰市竹溪县']);
    expect(pv.body.root).toContain('/ds_20261015_1');
    expect(pv.body.totals.segmentSec).toBeGreaterThan(0);
    const ex = await admin.post(`/api/batches/${batchId}/export`, { supplier: 'hangzhouchunke', dsDate: '20261015_1', regionIds: [regionA], onlyNew: false });
    expect(ex.status).toBe(200);
    for (let i = 0; i < 100; i++) {
      const st = (await admin.get(`/api/exports/${ex.body.id}`)).body.status;
      if (st !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const rec = (await admin.get('/api/exports?kind=batch')).body.find((e: any) => e.id === ex.body.id);
    expect(rec.status).toBe('done');
    expect(rec.regionIds).toEqual([regionA]);
    expect(rec.expiresAt).toBeTruthy();
    expect(rec.purgedAt).toBeNull();
  });

  it('日报：按北京时间日期汇总 segment duration 之和，作废的不算', async () => {
    const r = await admin.get('/api/exports/daily');
    expect(r.status).toBe(200);
    expect(r.body.days.length).toBe(1);
    const day = r.body.days[0];
    const rec = (await admin.get('/api/exports?kind=batch')).body[0];
    expect(day.exports).toBe(1);
    expect(day.audio).toBe(2);
    expect(day.segmentSec).toBeCloseTo(rec.report?.totals?.segmentSec ?? day.segmentSec, 3);
    expect(day.counties).toEqual(['湖北省十堰市竹溪县']);
    expect(day.dsDates).toEqual(['ds_20261015_1']);
    expect((await admin.get('/api/exports/daily?from=2026-13-01')).status).toBe(400);
    expect((await admin.get('/api/exports/daily?from=2030-01-02&to=2030-01-01')).status).toBe(400);
  });

  it('到期自动清理 zip，下载返回 410；作废立即删文件', async () => {
    const id = (await admin.get('/api/exports?kind=batch')).body[0].id;
    const file = path.join(s.config.dataDir, 'exports', `${id}.zip`);
    expect(existsSync(file)).toBe(true);
    // 没到期不删
    expect(await purgeExports(s.db, s.config.dataDir, 7)).toBe(0);
    await s.db.query(`update sy_exports set finished_at = ts_add(now(), -8 * 86400) where id = $1`, [id]);
    expect(await purgeExports(s.db, s.config.dataDir, 7)).toBe(1);
    expect(existsSync(file)).toBe(false);
    const dl = await admin.raw(`/api/exports/${id}/download`);
    expect(dl.status).toBe(410);
    expect((await dl.json()).error).toContain('重新导出');
    const rec = (await admin.get('/api/exports?kind=batch')).body[0];
    expect(rec.purgedAt).toBeTruthy();
    expect(rec.expiresAt).toBeNull();
    // 作废：文件马上删
    const fake = (await s.db.query<{ id: number }>(
      `insert into sy_exports(status, kind, batch_id, options, region_ids, created_by, finished_at) values ('done', 'batch', $1, '{}', '[]', (select created_by from sy_exports limit 1), now()) returning id`, [batchId],
    )).rows[0].id;
    await mkdir(path.join(s.config.dataDir, 'exports'), { recursive: true });
    await writeFile(path.join(s.config.dataDir, 'exports', `${fake}.zip`), 'x');
    expect((await admin.post(`/api/exports/${fake}/void`, {})).status).toBe(200);
    expect(existsSync(path.join(s.config.dataDir, 'exports', `${fake}.zip`))).toBe(false);
    // 日报不算作废的
    // 日报：清理了文件的导出仍算当天交付过，作废的不算
    expect((await admin.get('/api/exports/daily')).body.days[0].exports).toBe(1);
  });
});
