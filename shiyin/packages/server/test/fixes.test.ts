/**
 * 上线后审查出的并发、边界问题的回归测试：
 * 上传时任务包状态在事务里复核、非法参数、并发重传；放弃任务包限本人；退回修改不动停用句子；
 * 旧句子池不派任务包里的句子；导入预检与写入的区县匹配一致；导出并发、打包出错的清理；非数字 id 回 400。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processRecording } from '@shiyin/shared';
import { buildZip } from '../src/export/build';
import { reopenPackage } from '../src/packageLife';
import type { BlobStore } from '../src/storage';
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

async function upload(c: Client, meta: Record<string, unknown>, seed: number) {
  const p = goodWav(seed);
  const f = new FormData();
  f.append('meta', JSON.stringify({
    id: randomUUID(), speakerId: 0, transcript: 'ignored', noiseScene: '无', forced: false,
    clientCreatedAt: new Date().toISOString(), clientAnalysis: p.final, device: {}, ...meta,
  }));
  f.append('wav', new Blob([p.wav as BlobPart]), 'a.wav');
  return c.post('/api/recordings', undefined, { form: f });
}

/** 导入一个区县的需求包并整批发布，返回批次 id 和各任务包 id */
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

/** 让下一次 db.tx 先执行 before（模拟“事务外检查之后、事务开始之前”状态被别人改了），只生效一次 */
function beforeNextTx(before: (orig: typeof s.db.tx) => Promise<unknown>) {
  const orig = s.db.tx.bind(s.db);
  s.db.tx = (async (fn: Parameters<typeof orig>[0]) => {
    s.db.tx = orig;
    await before(orig);
    return orig(fn);
  }) as typeof s.db.tx;
  return orig;
}

let invite = '';
let wA: Client;
let wB: Client;
let wAId = 0;
let wBId = 0;

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  await admin.post('/api/orgs', { name: '回归测试组' });
  invite = (await admin.get('/api/orgs')).body[0].inviteCode;
  wA = s.client();
  expect((await wA.post(`/api/join/${invite}/register`, PROFILE('13900000001', '竹溪县'))).status).toBe(200);
  wB = s.client();
  expect((await wB.post(`/api/join/${invite}/register`, PROFILE('13900000002', '竹溪县'))).status).toBe(200);
  wAId = (await wA.get('/api/w/me')).body.id;
  wBId = (await wB.get('/api/w/me')).body.id;
});
afterAll(async () => { await s.close(); });

describe('上传录音：任务包状态在事务里复核', () => {
  let pkg = 0;
  let items: any[] = [];
  let regionId = 0;
  const fileOf = (id: string) => s.store.exists(`recordings/${regionId}/${id}.wav`);

  beforeAll(async () => {
    const b = await importBatch('上传复核', '竹溪县', 6, '竹溪', 6);
    pkg = b.pkgs[0];
    expect((await wA.post(`/api/w/packages/${pkg}/claim`)).status).toBe(200);
    const d = (await wA.get(`/api/w/packages/${pkg}`)).body;
    items = d.items;
    regionId = d.package.regionId;
  });

  it('检查之后包被提交了：事务里拦下，返回 package_submitted，不入库、不留文件', async () => {
    const id = randomUUID();
    beforeNextTx(() => s.db.query(`update sy_packages set status = 'submitted' where id = $1`, [pkg]));
    const r = await upload(wA, { id, sentenceId: items[0].sentenceId }, 1);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('package_submitted');
    expect((await s.db.query('select 1 from sy_recordings where id = $1', [id])).rowCount).toBe(0);
    expect(await fileOf(id)).toBe(false);
    await s.db.query(`update sy_packages set status = 'claimed' where id = $1`, [pkg]);
  });

  it('检查之后包被收回 / 超时：返回 package_lost，不留文件', async () => {
    const id1 = randomUUID();
    beforeNextTx(() => s.db.query(`update sy_packages set claimed_by = $2 where id = $1`, [pkg, wBId]));
    const r1 = await upload(wA, { id: id1, sentenceId: items[0].sentenceId }, 2);
    expect(r1.body.code).toBe('package_lost');
    expect(await fileOf(id1)).toBe(false);
    await s.db.query(`update sy_packages set claimed_by = $2 where id = $1`, [pkg, wAId]);

    const id2 = randomUUID();
    beforeNextTx(() => s.db.query(`update sy_packages set deadline_at = ts_add(now(), -60) where id = $1`, [pkg]));
    const r2 = await upload(wA, { id: id2, sentenceId: items[0].sentenceId }, 3);
    expect(r2.body.code).toBe('package_lost');
    expect(await fileOf(id2)).toBe(false);
    await s.db.query(`update sy_packages set deadline_at = ts_add(now(), 3600) where id = $1`, [pkg]);
  });

  it('参数非法：sentenceId 不是整数回 400；clientCreatedAt 乱填用服务器时间', async () => {
    expect((await upload(wA, { sentenceId: 'abc' }, 4)).status).toBe(400);
    expect((await upload(wA, { sentenceId: 1.5 }, 4)).status).toBe(400);
    const id = randomUUID();
    const r = await upload(wA, { id, sentenceId: items[1].sentenceId, clientCreatedAt: 'not a date' }, 5);
    expect(r.status).toBe(200);
    const row = (await s.db.query<{ t: Date }>('select client_created_at as t from sy_recordings where id = $1', [id])).rows[0];
    expect(Math.abs(new Date(row.t).getTime() - Date.now())).toBeLessThan(60_000);
    expect(await fileOf(id)).toBe(true);
  });

  it('同一 id 并发重传撞主键（SQLite 唯一约束冲突）：按幂等返回，不报 500，文件保留', async () => {
    const id = randomUUID();
    // 模拟另一条同 id 的请求抢先完成了同样的事务
    beforeNextTx(async () => {
      // 直接插一条同 id 的记录（字段和正常上传写入的一致即可）
      const sp = (await s.db.query<{ id: number }>('select id from sy_speakers where user_id = $1', [wAId])).rows[0].id;
      await s.db.query(
        `insert into sy_recordings(id, sentence_id, speaker_id, region_id, recorder_id, storage_key, sha256, bytes, duration_sec, voice_sec,
                                transcript, noise_scene, status, client_analysis, device, client_created_at, package_id)
         values ($1, $2, $3, $4, $5, $6, $7, 1, 5, 5, 'x', '无', 'pending_review', 'null', '{}', now(), $8)`,
        [id, items[2].sentenceId, sp, regionId, wAId, `recordings/${regionId}/${id}.wav`, `other-${id}`, pkg],
      );
    });
    const r = await upload(wA, { id, sentenceId: items[2].sentenceId }, 6);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id, status: 'pending_review', duplicate: true });
    expect((await s.db.query('select 1 from sy_recordings where id = $1', [id])).rowCount).toBe(1);
    expect(await fileOf(id)).toBe(true);
  });

  it('同一段音频换 id 再交仍判重复', async () => {
    const r = await upload(wA, { sentenceId: items[3].sentenceId }, 5);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('audio_duplicate');
  });
});

describe('放弃任务包：只能放弃自己名下的', () => {
  let pkg = 0;
  beforeAll(async () => {
    const b = await importBatch('放弃归属', '竹溪县', 2, '放弃', 2);
    pkg = b.pkgs[0];
    expect((await wB.post(`/api/w/packages/${pkg}/claim`)).status).toBe(200);
  });

  it('别人的包放弃不了（409），包仍在原领取人名下', async () => {
    expect((await wA.post(`/api/w/packages/${pkg}/release`)).status).toBe(409);
    const row = (await s.db.query<{ status: string; claimed_by: number }>('select status, claimed_by from sy_packages where id = $1', [pkg])).rows[0];
    expect(row).toEqual({ status: 'claimed', claimed_by: wBId });
  });

  it('reopenPackage 带 claimedBy：领取人不符时不动', async () => {
    expect(await s.db.tx((q) => reopenPackage(q, pkg, 'released', ['claimed'], false, wAId))).toBe(false);
    expect(await s.db.tx((q) => reopenPackage(q, pkg, 'released', ['claimed'], false, wBId))).toBe(true);
    expect((await s.db.query<{ status: string }>('select status from sy_packages where id = $1', [pkg])).rows[0].status).toBe('open');
  });
});

describe('退回修改不会重新启用停用的句子', () => {
  it('勾选里有停用句子：只退回录完的，停用的保持停用', async () => {
    const { pkgs } = await importBatch('退回停用', '竹山县', 3, '竹山', 3);
    const w = s.client();
    expect((await w.post(`/api/join/${invite}/register`, PROFILE('13900000003', '竹山县'))).status).toBe(200);
    expect((await w.post(`/api/w/packages/${pkgs[0]}/claim`)).status).toBe(200);
    const its = (await w.get(`/api/w/packages/${pkgs[0]}`)).body.items as any[];
    for (const [i, it] of its.entries()) expect((await upload(w, { sentenceId: it.sentenceId }, 100 + i)).body.status).toBe('pending_review');
    expect((await w.post(`/api/w/packages/${pkgs[0]}/submit`)).status).toBe(200);
    // 管理员停用了第 3 句（停用的句子保留原来的录音指向）
    await s.db.query(`update sy_sentences set status = 'disabled' where id = $1`, [its[2].sentenceId]);
    const ret = await admin.post(`/api/batches/packages/${pkgs[0]}/return`, { sentenceIds: [its[0].sentenceId, its[2].sentenceId], note: '重录' });
    expect(ret.body).toEqual({ rejected: 1 });
    const st = (await s.db.query<{ id: number; status: string }>('select id, status from sy_sentences where package_id = $1 order by seq', [pkgs[0]])).rows.map((x) => x.status);
    expect(st).toEqual(['available', 'done', 'disabled']);
  });
});

describe('旧句子池派单不领任务包里的句子', () => {
  it('同一区县既有任务包句子、未分包句子，又有旧句子池句子：只派旧句子池的', async () => {
    const { batchId } = await importBatch('池子隔离', '房县', 3, '房县', 2);
    const regionId = (await s.db.query<{ id: number }>(`select id from sy_regions where county = '房县'`)).rows[0].id;
    // 第 3 句移出到未分包（batch_id 有、package_id 为空）
    await s.db.query(`update sy_sentences set package_id = null where batch_id = $1 and seq = 3`, [batchId]);
    await s.db.query(`insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values ($1, 100, '旧池子一句。', '旧池子一句。')`, [regionId]);
    const u = await admin.post('/api/users', { username: 'poolrec', displayName: '录音员', role: 'recorder', regionIds: [regionId] });
    const rec = s.client();
    await rec.login('poolrec', u.body.tempPassword, 'Recorder123');
    const sp = await rec.post(`/api/regions/${regionId}/speakers`, {
      nameAbbr: 'ZXM', gender: 'female', age: 62, occupation: '退休人员', nativeProvince: '湖北省', nativeCity: '十堰市', nativeCounty: '房县',
      residence: '城关镇', longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true,
    });
    expect(sp.status).toBe(200);
    const r = await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId: sp.body.id, count: 10 });
    expect(r.body.tasks.map((t: any) => t.textDialect)).toEqual(['旧池子一句。']);
    const again = await rec.post(`/api/regions/${regionId}/tasks/next`, { speakerId: sp.body.id, count: 10, exclude: [r.body.tasks[0].sentenceId] });
    expect(again.body.code).toBe('pool_empty');
  });
});

describe('导入：预检和写入用同一套区县匹配', () => {
  it('区县名称写法不同（郧西 / 郧西县）但句子都导入过：不建空批次', async () => {
    const g = (await s.db.query<{ id: number }>(
      `insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py)
       values ('西南官话', 'xinanguanhua', '湖北', 'hubei', '十堰', 'shiyan', '郧西', 'yunxixian') returning id`,
    )).rows[0].id;
    for (let i = 1; i <= 2; i++) {
      await s.db.query('insert into sy_sentences(region_id, seq, text_dialect, text_mandarin) values ($1, $2, $3, $4)', [g, i, `郧西第${i}句方言。`, `郧西第${i}句普通话。`]);
    }
    const before = (await s.db.query<{ n: number }>('select count(*) as n from sy_batches')).rows[0].n;
    const f = new FormData();
    f.append('files', new Blob([countyJsonl('湖北省', '十堰市', '郧西县', 2, '郧西')]), 'm.jsonl');
    f.append('paths', JSON.stringify(['郧西重复/shiyan/yunxixian/hubei_shiyan_yunxixian_metadata.jsonl']));
    const pre = await admin.post('/api/batches/import/preview', undefined, { form: f });
    expect(pre.body.counties[0].existing).toBe(2);
    const done = await admin.post('/api/batches/import/commit', { token: pre.body.token, name: '郧西重复', packageSize: 10 });
    expect(done.status).toBe(409);
    expect((await s.db.query<{ n: number }>('select count(*) as n from sy_batches')).rows[0].n).toBe(before);
  });
});

describe('导出：并发登记、打包出错', () => {
  it('同时点两次按批次导出：一个成功、一个 409，不会 500，也不会两个一起跑', async () => {
    const batchId = (await s.db.query<{ id: number }>(`select id from sy_batches where name = '上传复核'`)).rows[0].id;
    const body = { reviewedOnly: false, onlyNew: false, supplier: 'hangzhouchunke' };
    const rs = await Promise.all([admin.post(`/api/batches/${batchId}/export`, body), admin.post(`/api/batches/${batchId}/export`, body)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    const id = rs.find((r) => r.status === 200)!.body.id;
    for (let i = 0; i < 100; i++) {
      const st = (await admin.get(`/api/exports/${id}`)).body.status;
      if (st !== 'running') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await admin.get(`/api/exports/${id}`)).body.status).toBe('done');
    expect((await s.db.query<{ n: number }>(`select count(*) as n from sy_exports`)).rows[0].n).toBe(1);
  });

  it('打包中途读文件出错：buildZip 抛错、删掉 .part，不触发 unhandledRejection', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shiyin-zip-'));
    try {
      const store: BlobStore = {
        put: async () => {},
        exists: async () => true,
        delete: async () => {},
        get: async () => {
          let n = 0;
          const stream = new Readable({
            read() {
              if (n++ < 2) this.push(Buffer.alloc(64 * 1024, 1));
              else this.destroy(new Error('磁盘读错误'));
            },
          });
          return { stream, size: 1 << 20 };
        },
      };
      const out = path.join(dir, '1.zip');
      const plan = { root: 'r', texts: [{ path: 'r/a.txt', content: 'x' }], items: [{ storageKey: 'a.wav', path: 'r/a.wav', bytes: 1 << 20 }], speakerSheet: [] };
      await expect(buildZip(plan as never, store, out, { speakerSheet: false })).rejects.toThrow();
      expect(existsSync(`${out}.part`)).toBe(false);
      expect(existsSync(out)).toBe(false);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('非数字 id 回 400', () => {
  it('批次、导出、兼职管理、兼职端的 :id 路由', async () => {
    expect((await admin.get('/api/batches/abc')).status).toBe(400);
    expect((await admin.patch('/api/batches/abc', { name: 'x' })).status).toBe(400);
    expect((await admin.get('/api/batches/packages/abc')).status).toBe(400);
    expect((await admin.post('/api/batches/packages/99999999999/void')).status).toBe(400);
    expect((await admin.get('/api/batches/packages')).status).toBe(200);
    expect((await admin.get('/api/exports/abc')).status).toBe(400);
    expect((await admin.post('/api/exports/abc/void')).status).toBe(400);
    expect((await admin.patch('/api/workers/abc/home', { homeProvince: '湖北省', homeCounty: '竹溪县' })).status).toBe(400);
    expect((await wA.get('/api/w/packages/abc')).status).toBe(400);
    expect((await wA.post('/api/w/packages/abc/release')).status).toBe(400);
  });
});
