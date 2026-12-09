/**
 * 交付包上传到甲方 OSS：用一个假的 OSS（校验 V1 签名）测上传、跳过已传、失败后继续上传、权限错误、供应商不对、没配置。
 */
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ossUploadTiming } from '../src/export/ossUpload';
import { listZip, openZipEntry } from '../src/export/zipRead';
import { startTestServer } from './helpers';

const SECRET = 'test-secret-0123456789';
const BUCKET = 'aigc-audio-ext';
const objects = new Map<string, Buffer>();
const failPut = new Map<string, number>();
let deny = false;
let puts = 0;
let ossServer: http.Server;
let ossBase = '';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;
let adminId = 0;

const ROOT = 'source_chunke/试录/ds_20261209/xinanguanhua/湖北省/十堰市/房县';
const wav = crypto.randomBytes(300_000);
const text = '房县 文本\n'.repeat(5000);

function startOss() {
  ossServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const [, bucket, ...rest] = url.pathname.split('/');
      const key = rest.map(decodeURIComponent).join('/');
      const date = String(req.headers.date ?? '');
      const type = String(req.headers['content-type'] ?? '');
      const want = crypto.createHmac('sha1', SECRET).update(`${req.method}\n\n${type}\n${date}\n/${bucket}/${key}`).digest('base64');
      if (deny || req.headers.authorization !== `OSS test-id:${want}`) {
        res.writeHead(403, { 'content-type': 'application/xml' });
        return res.end(`<Error><Code>${deny ? 'AccessDenied' : 'SignatureDoesNotMatch'}</Code><Message>denied</Message></Error>`);
      }
      if (req.method === 'HEAD') {
        const o = objects.get(key);
        res.writeHead(o ? 200 : 404, o ? { 'content-length': o.length } : {});
        return res.end();
      }
      if (req.method === 'PUT') {
        puts++;
        const left = failPut.get(key) ?? 0;
        if (left > 0) {
          failPut.set(key, left - 1);
          res.writeHead(500);
          return res.end('<Error><Code>InternalError</Code></Error>');
        }
        const body = Buffer.concat(chunks);
        if (body.length !== Number(req.headers['content-length'])) {
          res.writeHead(400);
          return res.end('<Error><Code>IncompleteBody</Code></Error>');
        }
        objects.set(key, body);
        res.writeHead(200);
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

async function makeZip(file: string, top = 'source_chunke') {
  await mkdir(path.dirname(file), { recursive: true });
  const out = createWriteStream(file);
  const z = new ZipArchive({ zlib: { level: 6 } });
  z.pipe(out);
  const root = ROOT.replace('source_chunke', top);
  z.append(wav, { name: `${root}/audio/湖北省_十堰市_房县_spk001_sample001.wav`, store: true });
  z.append(wav.subarray(0, 1000), { name: `${root}/audio/湖北省_十堰市_房县_spk001_sample002.wav`, store: true });
  z.append(text, { name: `${root}/metadata.list` });
  z.append('', { name: `${root}/empty.txt` });
  const done = new Promise((r) => out.on('close', r));
  await z.finalize();
  await done;
}

async function addExport(supplier = 'chunke') {
  const id = (await s.db.query<{ id: number }>(
    `insert into sy_exports(status, options, region_ids, created_by, audio_count, voice_sec, kind, finished_at, progress)
     values ('done', $1, $2, $3, 2, 10, 'batch', now(), 1) returning id`,
    [JSON.stringify({ supplier, phase: '试录', dsDate: '20261209', batchName: 'b' }), JSON.stringify([1]), adminId],
  )).rows[0].id;
  await makeZip(path.join(s.config.dataDir, 'exports', `${id}.zip`), `source_${supplier}`);
  return id;
}

async function waitOss(id: number) {
  for (let i = 0; i < 200; i++) {
    const row = (await admin.get('/api/exports')).body.find((e: { id: number }) => e.id === id);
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
  it('列出条目并读出原内容（stored 和 deflate）', async () => {
    const file = path.join(s.config.dataDir, 'ziptest', 'a.zip');
    await makeZip(file);
    const entries = await listZip(file);
    expect(entries.map((e) => e.name.split('/').pop())).toEqual(['湖北省_十堰市_房县_spk001_sample001.wav', '湖北省_十堰市_房县_spk001_sample002.wav', 'metadata.list', 'empty.txt']);
    const read = async (i: number) => {
      const parts: Buffer[] = [];
      for await (const c of await openZipEntry(file, entries[i])) parts.push(c as Buffer);
      return Buffer.concat(parts);
    };
    expect((await read(0)).equals(wav)).toBe(true);
    expect((await read(2)).toString('utf8')).toBe(text);
    expect((await read(3)).length).toBe(0);
  });
});

describe('上传到甲方 OSS', () => {
  it('没配置密钥时不能上传', async () => {
    const id = await addExport();
    expect((await admin.get('/api/exports/oss-config')).body).toMatchObject({ enabled: false, supplier: 'chunke' });
    const r = await admin.post(`/api/exports/${id}/oss-upload`);
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('没有配置');
  });

  it('上传全部文件；失败的可以继续上传，已传的跳过；供应商不对、权限错误、已清理都拦下', async () => {
    Object.assign(s.config.oss, { accessKeyId: 'test-id', accessKeySecret: SECRET, endpoint: ossBase });
    expect((await admin.get('/api/exports/oss-config')).body).toMatchObject({ enabled: true, prefix: 'label/multimodal_audio/QCFY/' });

    // 供应商目录不是 chunke
    const other = await addExport('hangzhouchunke');
    const bad = await admin.post(`/api/exports/${other}/oss-upload`);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('source_chunke');

    const id = await addExport();
    const r = await admin.post(`/api/exports/${id}/oss-upload`);
    expect(r.status).toBe(200);
    expect(r.body.dir).toBe('oss://aigc-audio-ext/label/multimodal_audio/QCFY/source_chunke/试录/ds_20261209/');
    let row = await waitOss(id);
    expect(row).toMatchObject({ ossStatus: 'done', ossTotal: 4, ossDone: 4, ossBy: expect.any(String) });
    const key = (n: string) => `label/multimodal_audio/QCFY/${ROOT}/${n}`;
    expect(objects.get(key('audio/湖北省_十堰市_房县_spk001_sample001.wav'))!.equals(wav)).toBe(true);
    expect(objects.get(key('metadata.list'))!.toString('utf8')).toBe(text);
    expect(objects.get(key('empty.txt'))!.length).toBe(0);
    const audit = (await s.db.query(`select 1 from audit_log where action = 'shiyin.export_oss_upload' and target = $1`, [String(id)])).rowCount;
    expect(audit).toBe(1);

    // 删掉一个、另一个一直失败：任务失败，提示继续上传
    objects.delete(key('metadata.list'));
    objects.delete(key('audio/湖北省_十堰市_房县_spk001_sample002.wav'));
    failPut.set(key('metadata.list'), 10);
    puts = 0;
    expect((await admin.post(`/api/exports/${id}/oss-upload`)).status).toBe(200);
    row = await waitOss(id);
    expect(row.ossStatus).toBe('failed');
    expect(row.ossError).toContain('1 个文件上传失败');
    expect(objects.has(key('audio/湖北省_十堰市_房县_spk001_sample002.wav'))).toBe(true);

    // 继续上传：只补没传的
    failPut.clear();
    puts = 0;
    expect((await admin.post(`/api/exports/${id}/oss-upload`)).status).toBe(200);
    row = await waitOss(id);
    expect(row).toMatchObject({ ossStatus: 'done', ossDone: 4 });
    expect(puts).toBe(1);

    // 权限被拒：直接失败
    deny = true;
    objects.clear();
    expect((await admin.post(`/api/exports/${id}/oss-upload`)).status).toBe(200);
    row = await waitOss(id);
    expect(row.ossStatus).toBe('failed');
    expect(row.ossError).toContain('AccessDenied');
    deny = false;

    // 文件已被清理
    await s.db.query('update sy_exports set purged_at = now() where id = $1', [id]);
    expect((await admin.post(`/api/exports/${id}/oss-upload`)).status).toBe(410);
  });
});
