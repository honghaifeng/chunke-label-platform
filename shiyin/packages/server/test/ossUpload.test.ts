/**
 * 交付包上传到甲方 OSS：用一个假的 OSS（校验 V1 签名，含 x-oss-meta 头）测
 * 预检、确认、并发、上传内容、CRC 跳过、续传、一个分区只传一个包、发音人表拦截、zip 损坏、作废互斥、权限错误、zip64。
 */
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { ZipArchive } from 'archiver';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ossUploadTiming } from '../src/export/ossUpload';
import { listZip, openZipEntry } from '../src/export/zipRead';
import { startTestServer } from './helpers';

const SECRET = 'test-secret-0123456789';
interface Obj { body: Buffer; crc: string | null }
const objects = new Map<string, Obj>();
const failPut = new Map<string, number>();
let deny = false;
let puts = 0;
let lists = 0;
let putDelayMs = 0;
let ossServer: http.Server;
let ossBase = '';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;
let adminId = 0;

const P = 'label/multimodal_audio/QCFY/';
const rootOf = (ds: string, top = 'source_chunke') => `${top}/试录/ds_${ds}/xinanguanhua/湖北省/十堰市/房县`;
const wav = crypto.randomBytes(300_000);
const text = '房县 文本\n'.repeat(5000);
const put = (key: string, body: Buffer, crc: string | null = null) => objects.set(key, { body, crc });

function startOss() {
  ossServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url!, 'http://x');
      const [, bucket, ...rest] = url.pathname.split('/');
      const key = rest.map(decodeURIComponent).join('/');
      const date = String(req.headers.date ?? '');
      const type = String(req.headers['content-type'] ?? '');
      const canon = Object.keys(req.headers).filter((h) => h.startsWith('x-oss-')).sort().map((h) => `${h}:${req.headers[h]}\n`).join('');
      const want = crypto.createHmac('sha1', SECRET).update(`${req.method}\n\n${type}\n${date}\n${canon}/${bucket}/${key}`).digest('base64');
      if (deny || req.headers.authorization !== `OSS test-id:${want}`) {
        res.writeHead(403, { 'content-type': 'application/xml' });
        return res.end(req.method === 'HEAD' ? undefined : `<Error><Code>${deny ? 'AccessDenied' : 'SignatureDoesNotMatch'}</Code><Message>denied</Message></Error>`);
      }
      if (req.method === 'GET' && key === '') {
        // ListObjects：每页只给 2 个，测翻页；key 按 encoding-type=url 编码
        lists++;
        const prefix = url.searchParams.get('prefix') ?? '';
        const marker = url.searchParams.get('marker') ?? '';
        const all = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > marker).sort();
        const page = all.slice(0, 2);
        const more = all.length > 2;
        res.writeHead(200, { 'content-type': 'application/xml' });
        return res.end(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextMarker>${encodeURIComponent(page[1])}</NextMarker>` : ''}${page
          .map((k) => `<Contents><Key>${encodeURIComponent(k)}</Key><Size>${objects.get(k)!.body.length}</Size></Contents>`).join('')}</ListBucketResult>`);
      }
      if (req.method === 'HEAD') {
        const o = objects.get(key);
        res.writeHead(o ? 200 : 404, o ? { 'content-length': o.body.length, ...(o.crc ? { 'x-oss-meta-crc32': o.crc } : {}) } : {});
        return res.end();
      }
      if (req.method === 'PUT') {
        puts++;
        if (putDelayMs) await new Promise((r) => setTimeout(r, putDelayMs));
        const left = failPut.get(key) ?? 0;
        if (left > 0) {
          failPut.set(key, left - 1);
          res.writeHead(500);
          return res.end('<Error><Code>InternalError</Code></Error>');
        }
        const body = Buffer.concat(chunks);
        // 真 OSS：字节没收齐不会提交
        if (body.length !== Number(req.headers['content-length'])) {
          res.writeHead(400);
          return res.end('<Error><Code>IncompleteBody</Code></Error>');
        }
        put(key, body, String(req.headers['x-oss-meta-crc32'] ?? '') || null);
        res.writeHead(200, { etag: `"${crypto.createHash('md5').update(body).digest('hex').toUpperCase()}"` });
        return res.end();
      }
      res.writeHead(405);
      res.end();
    });
  });
  return new Promise<void>((r) => ossServer.listen(0, () => {
    ossBase = `http://127.0.0.1:${(ossServer.address() as AddressInfo).port}`;
    r();
  }));
}

async function makeZip(file: string, root: string, opts: { speakerSheet?: boolean; zip64?: boolean } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const out = createWriteStream(file);
  const z = new ZipArchive({ zlib: { level: 6 }, forceZip64: !!opts.zip64 } as ConstructorParameters<typeof ZipArchive>[0]);
  z.pipe(out);
  z.append(wav, { name: `${root}/audio/湖北省_十堰市_房县_spk001_sample001.wav`, store: true });
  z.append(wav.subarray(0, 1000), { name: `${root}/audio/湖北省_十堰市_房县_spk001_sample002.wav`, store: true });
  z.append(text, { name: `${root}/metadata.list` });
  z.append('', { name: `${root}/empty.txt` });
  if (opts.speakerSheet) z.append('xlsx', { name: 'source_chunke/其它文件/发音人信息.xlsx' });
  const done = new Promise((r) => out.on('close', r));
  await z.finalize();
  await done;
}

async function addExport(ds: string, opts: { supplier?: string; speakerSheet?: boolean } = {}) {
  const supplier = opts.supplier ?? 'chunke';
  const id = (await s.db.query<{ id: number }>(
    `insert into sy_exports(status, options, region_ids, created_by, audio_count, voice_sec, kind, finished_at, progress, report)
     values ('done', $1, $2, $3, 2, 10, 'batch', now(), 1, $4) returning id`,
    [JSON.stringify({ supplier, phase: '试录', dsDate: ds, batchName: '房县批次' }), JSON.stringify([1]), adminId,
      JSON.stringify({ counties: [{ name: '湖北省十堰市房县', dir: 'x', audio: 2, voiceSec: 10 }] })],
  )).rows[0].id;
  await makeZip(path.join(s.config.dataDir, 'exports', `${id}.zip`), rootOf(ds, `source_${supplier}`), opts);
  return id;
}

const up = (id: number, ds: string, files = 4) => admin.post(`/api/exports/${id}/oss-upload`, { confirm: `ds_${ds}`, files });
const rowOf = async (id: number) => (await admin.get('/api/exports')).body.find((e: { id: number }) => e.id === id);
async function waitOss(id: number) {
  for (let i = 0; i < 400; i++) {
    const row = await rowOf(id);
    if (row.ossStatus !== 'running') return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('上传超时');
}

beforeAll(async () => {
  await startOss();
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  adminId = (await s.db.query<{ id: number }>(`select id from sy_users where username = 'admin'`)).rows[0].id;
  ossUploadTiming.retryBaseMs = 1;
});
afterAll(async () => {
  await s.close();
  ossServer.close();
});

describe('zip 读取', () => {
  it('列出条目并读出原内容（stored 和 deflate），带 CRC；zip64 也行', async () => {
    for (const zip64 of [false, true]) {
      const file = path.join(s.config.dataDir, 'ziptest', `a${zip64 ? 64 : ''}.zip`);
      await makeZip(file, rootOf('20261209'), { zip64 });
      const entries = await listZip(file);
      expect(entries.map((e) => e.name.split('/').pop())).toEqual(['湖北省_十堰市_房县_spk001_sample001.wav', '湖北省_十堰市_房县_spk001_sample002.wav', 'metadata.list', 'empty.txt']);
      expect(entries[0].crc32).toBe(zlib.crc32(wav));
      const read = async (i: number) => {
        const parts: Buffer[] = [];
        for await (const c of await openZipEntry(file, entries[i])) parts.push(c as Buffer);
        return Buffer.concat(parts);
      };
      expect((await read(0)).equals(wav)).toBe(true);
      expect((await read(2)).toString('utf8')).toBe(text);
      expect((await read(3)).length).toBe(0);
    }
  });
});

describe('上传到甲方 OSS', () => {
  it('没配置密钥时不能上传', async () => {
    const id = await addExport('20261201');
    expect((await admin.get('/api/exports/oss-config')).body).toMatchObject({ enabled: false, supplier: 'chunke' });
    const r = await up(id, '20261201');
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('没有配置');
  });

  it('预检、确认、并发、内容、CRC 跳过、续传、权限错误、已清理', async () => {
    Object.assign(s.config.oss, { accessKeyId: 'test-id', accessKeySecret: SECRET, endpoint: ossBase });
    expect((await admin.get('/api/exports/oss-config')).body).toMatchObject({ enabled: true, prefix: P });

    // 供应商目录不是 chunke
    const other = await addExport('20261202', { supplier: 'hangzhouchunke' });
    const bad = await up(other, '20261202');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('source_chunke');

    const ds = '20261209';
    const id = await addExport(ds);
    const key = (n: string) => `${P}${rootOf(ds)}/${n}`;
    // OSS 目录里已有：别的区县的文件（不动）、本包同名同大小但内容不同且不是我们传的（要覆盖）、同名不同大小（覆盖）、别的分区（不在比对范围）
    put(`${P}source_chunke/试录/ds_${ds}/xinanguanhua/湖北省/十堰市/竹山县/a.wav`, Buffer.from('x'));
    put(key('audio/湖北省_十堰市_房县_spk001_sample002.wav'), Buffer.alloc(1000));
    put(key('metadata.list'), Buffer.from('old'));
    put(`${P}source_chunke/试录/ds_20261208/other.wav`, Buffer.from('y'));
    const pf = await admin.get(`/api/exports/${id}/oss-preflight`);
    expect(pf.status).toBe(200);
    expect(pf.body).toMatchObject({
      url: `oss://aigc-audio-ext/${P}source_chunke/试录/ds_${ds}/`, batchName: '房县批次',
      phase: '试录', dsDate: ds, files: 4, wavFiles: 2, confirmWord: `ds_${ds}`,
      counties: [{ name: '湖北省十堰市房县', audio: 2 }],
      remote: { existing: 3, sameSize: 1, overwrite: 1, newFiles: 2, others: 1 },
    });
    expect(lists).toBeGreaterThan(1); // 翻页了
    expect(pf.body.remote.overwriteList[0]).toMatchObject({ name: 'xinanguanhua/湖北省/十堰市/房县/metadata.list', remote: 3 });

    // 没输入确认 / 输错 / 文件数对不上：都不开始
    expect((await admin.post(`/api/exports/${id}/oss-upload`)).status).toBe(400);
    expect((await admin.post(`/api/exports/${id}/oss-upload`, { confirm: 'ds_20261208', files: 4 })).status).toBe(400);
    expect((await up(id, ds, 5)).status).toBe(409);
    expect((await rowOf(id)).ossStatus).toBeNull();

    // 两个请求同时点：只有一个开始
    const [r, r2] = await Promise.all([up(id, ds), up(id, ds)]);
    expect([r.status, r2.status].sort()).toEqual([200, 409]);
    expect((r.status === 200 ? r : r2).body.dir).toBe(`oss://aigc-audio-ext/${P}source_chunke/试录/ds_${ds}/`);
    let row = await waitOss(id);
    expect(row).toMatchObject({ ossStatus: 'done', ossTotal: 4, ossDone: 4, ossBy: expect.any(String) });
    expect(objects.get(key('audio/湖北省_十堰市_房县_spk001_sample001.wav'))!.body.equals(wav)).toBe(true);
    // 同大小、不是我们传的旧文件也被覆盖成正确内容
    expect(objects.get(key('audio/湖北省_十堰市_房县_spk001_sample002.wav'))!.body.equals(wav.subarray(0, 1000))).toBe(true);
    expect(objects.get(key('metadata.list'))!.body.toString('utf8')).toBe(text);
    expect(objects.get(key('metadata.list'))!.crc).toBe((zlib.crc32(Buffer.from(text)) >>> 0).toString(16).padStart(8, '0'));
    expect(objects.get(key('empty.txt'))!.body.length).toBe(0);
    expect(objects.get(`${P}source_chunke/试录/ds_${ds}/xinanguanhua/湖北省/十堰市/竹山县/a.wav`)!.body.toString()).toBe('x');
    expect((await s.db.query(`select 1 from audit_log where action = 'shiyin.export_oss_upload' and target = $1`, [String(id)])).rowCount).toBe(1);

    // 删掉一个、另一个一直失败：任务失败，提示继续上传
    objects.delete(key('metadata.list'));
    objects.delete(key('audio/湖北省_十堰市_房县_spk001_sample002.wav'));
    failPut.set(key('metadata.list'), 10);
    expect((await up(id, ds)).status).toBe(200);
    row = await waitOss(id);
    expect(row.ossStatus).toBe('failed');
    expect(row.ossError).toContain('1 个文件上传失败');
    expect(objects.has(key('audio/湖北省_十堰市_房县_spk001_sample002.wav'))).toBe(true);
    expect(objects.has(key('metadata.list'))).toBe(false);

    // 继续上传：只补没传的（其它大小和 CRC 都一致，跳过）
    failPut.clear();
    puts = 0;
    expect((await up(id, ds)).status).toBe(200);
    row = await waitOss(id);
    expect(row).toMatchObject({ ossStatus: 'done', ossDone: 4 });
    expect(puts).toBe(1);

    // 权限被拒：直接失败
    deny = true;
    expect((await up(id, ds)).status).toBe(200);
    row = await waitOss(id);
    expect(row.ossStatus).toBe('failed');
    expect(row.ossError).toContain('AccessDenied');
    deny = false;

    // 同一个分区再生成一个包：不让传（会覆盖 metadata / dataset_info）
    const second = await addExport(ds);
    const sec = await admin.get(`/api/exports/${second}/oss-preflight`);
    expect(sec.status).toBe(409);
    expect(sec.body.error).toContain(`#${id}`);
    expect(sec.body.error).toContain(`ds_${ds}_1`);
    expect((await up(second, ds)).status).toBe(409);
    // 第 1 次返修 ds_日期_1 可以传；再来一个同日期的包，提示第 2 次返修 ds_日期_2
    const rework1 = await addExport(`${ds}_1`);
    expect((await up(rework1, `${ds}_1`)).status).toBe(200);
    expect((await waitOss(rework1)).ossStatus).toBe('done');
    const rework2 = await addExport(`${ds}_1`);
    const sec2 = await admin.get(`/api/exports/${rework2}/oss-preflight`);
    expect(sec2.status).toBe(409);
    expect(sec2.body.error).toContain(`ds_${ds}_2`);

    // 文件已被清理
    await s.db.query('update sy_exports set purged_at = now() where id = $1', [id]);
    expect((await up(id, ds)).status).toBe(410);
  });

  it('附带发音人表的包不能传；zip 损坏的文件不会传上去；上传中不能作废', async () => {
    const withSheet = await addExport('20261203', { speakerSheet: true });
    const r = await admin.get(`/api/exports/${withSheet}/oss-preflight`);
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('发音人信息表');

    // 改坏 zip 里 wav 的一个字节（stored，大小不变，CRC 对不上）
    const ds = '20261204';
    const broken = await addExport(ds);
    const file = path.join(s.config.dataDir, 'exports', `${broken}.zip`);
    const e = (await listZip(file))[0];
    const fh = await open(file, 'r+');
    const h = Buffer.alloc(30);
    await fh.read(h, 0, 30, e.localHeaderOffset);
    const at = e.localHeaderOffset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28) + 100;
    const b = Buffer.alloc(1);
    await fh.read(b, 0, 1, at);
    b[0] ^= 0xff;
    await fh.write(b, 0, 1, at);
    await fh.close();
    expect((await up(broken, ds)).status).toBe(200);
    const row = await waitOss(broken);
    expect(row.ossStatus).toBe('failed');
    expect(objects.has(`${P}${rootOf(ds)}/audio/湖北省_十堰市_房县_spk001_sample001.wav`)).toBe(false);
    expect(objects.has(`${P}${rootOf(ds)}/metadata.list`)).toBe(true);

    // 上传中作废：拒绝
    const ds2 = '20261205';
    const slow = await addExport(ds2);
    putDelayMs = 300;
    expect((await up(slow, ds2)).status).toBe(200);
    const v = await admin.post(`/api/exports/${slow}/void`, { reason: 't' });
    expect(v.status).toBe(409);
    expect(v.body.error).toContain('正在上传');
    expect((await waitOss(slow)).ossStatus).toBe('done');
    putDelayMs = 0;
    // 传完可以作废
    expect((await admin.post(`/api/exports/${slow}/void`, { reason: 't' })).status).toBe(200);
  });
});
