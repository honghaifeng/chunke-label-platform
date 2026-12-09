/**
 * 阿里云 OSS 最小客户端：V1 签名的 PUT（流式上传）、HEAD、列目录。不依赖 ali-oss。
 * 只用于把交付包逐个文件传到甲方 bucket。密钥只在内存里用来签名，不写日志。
 *
 * 上传时边传边算 CRC32 和 MD5：
 * - 读出的字节数、CRC32 必须和 zip 目录里记的一致（zip 损坏、读错就不传）；
 * - OSS 返回的 ETag（简单上传就是内容 MD5）必须和本地算的一致（传输出错就重试）；
 * - CRC32 写进对象的 x-oss-meta-crc32，下次 HEAD 时大小和 CRC 都一致才算“已传过、跳过”。
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { pipeline, Transform, type Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { OssConfig } from './config';

export function ossConfigured(c: OssConfig): boolean {
  // 目录前缀、供应商为空时不算配置好：否则“只能传到授权目录 / 只能传 source_chunke”的约束就没了
  return !!(c.accessKeyId && c.accessKeySecret && c.bucket && c.endpoint && c.prefix && c.prefix !== '/' && c.supplier);
}

/** 本机测试地址（http://127.0.0.1:端口）用路径风格；正式都是 https://bucket.endpoint/key */
function baseUrl(c: OssConfig): string {
  const m = c.endpoint.match(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/);
  if (m) return `${c.endpoint}/${c.bucket}/`;
  const host = c.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return `https://${c.bucket}.${host}/`;
}
const objectUrl = (c: OssConfig, key: string) => new URL(baseUrl(c) + key.split('/').map(encodeURIComponent).join('/'));

/** V1 签名；ossHeaders 是 x-oss- 开头的头（小写名），按名字排序拼进签名串 */
export function ossSign(secret: string, verb: string, contentMd5: string, contentType: string, date: string, bucket: string, key: string, ossHeaders: Record<string, string> = {}): string {
  const canon = Object.keys(ossHeaders).sort().map((k) => `${k}:${ossHeaders[k]}\n`).join('');
  return crypto.createHmac('sha1', secret).update(`${verb}\n${contentMd5}\n${contentType}\n${date}\n${canon}/${bucket}/${key}`).digest('base64');
}

export class OssError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

interface Resp { status: number; headers: http.IncomingHttpHeaders; text: string }

function send(c: OssConfig, verb: 'PUT' | 'HEAD' | 'GET', url: URL, key: string, opt: { body?: Readable; size?: number; type?: string; ossHeaders?: Record<string, string>; timeoutMs?: number } = {}): Promise<Resp> {
  const date = new Date().toUTCString();
  const type = opt.type ?? '';
  const ossHeaders = opt.ossHeaders ?? {};
  const headers: Record<string, string | number> = {
    Date: date,
    Authorization: `OSS ${c.accessKeyId}:${ossSign(c.accessKeySecret, verb, '', type, date, c.bucket, key, ossHeaders)}`,
    ...ossHeaders,
  };
  if (opt.body) {
    headers['Content-Type'] = type;
    headers['Content-Length'] = opt.size ?? 0;
  }
  return new Promise<Resp>((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, r?: Resp) => {
      if (settled) return;
      settled = true;
      // 不管成功失败，源文件流都关掉（pipe 在目标出错时不会自动关源，会泄漏文件句柄）
      opt.body?.destroy();
      if (err) reject(err);
      else resolve(r!);
    };
    const req = (url.protocol === 'https:' ? https : http).request(url, { method: verb, headers, timeout: opt.timeoutMs ?? 120_000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (verb === 'GET' || text.length < 4000) text += d; });
      res.on('end', () => done(null, { status: res.statusCode ?? 0, headers: res.headers, text }));
      res.on('error', (e) => done(e));
    });
    // 写出的字节数必须等于 Content-Length，多了少了都报错（默认不检查）
    (req as http.ClientRequest & { strictContentLength: boolean }).strictContentLength = true;
    req.on('timeout', () => req.destroy(new Error('OSS 请求超时')));
    req.on('error', (e) => done(e));
    if (opt.body) pipeline(opt.body, req, (err) => { if (err) { req.destroy(err); done(err); } });
    else req.end();
  });
}

function errOf(r: Resp): OssError {
  // HEAD 出错时没有响应体：错误码在 x-oss-ec 头里（没有就按状态码说）
  const code = (r.text.match(/<Code>(.*?)<\/Code>/) || [])[1] ?? (r.status === 403 ? 'AccessDenied' : r.status === 404 ? 'NoSuchKey' : 'HTTP' + r.status);
  const msg = (r.text.match(/<Message>(.*?)<\/Message>/) || [])[1] ?? (r.headers['x-oss-ec'] ? `EC ${r.headers['x-oss-ec']}` : '');
  return new OssError(r.status, code, `OSS ${r.status} ${code}${msg ? ' ' + msg : ''}`);
}

/** 对象的大小和我们写进去的 CRC32（不是我们传的就没有 crc32）；不存在返回 null */
export async function ossHead(c: OssConfig, key: string): Promise<{ size: number; crc32: string | null } | null> {
  const r = await send(c, 'HEAD', objectUrl(c, key), key, { timeoutMs: 30_000 });
  if (r.status === 404) return null;
  if (r.status !== 200) throw errOf(r);
  const crc = r.headers['x-oss-meta-crc32'];
  return { size: Number(r.headers['content-length'] ?? -1), crc32: typeof crc === 'string' ? crc.toLowerCase() : null };
}

/** 只要大小（预检用） */
export async function ossHeadSize(c: OssConfig, key: string): Promise<number | null> {
  return (await ossHead(c, key))?.size ?? null;
}

export const crcHex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');

/**
 * 上传一个文件。stream 是解压后的内容，size / crc32 是 zip 目录里记的。
 * 字节数、CRC 对不上不会提交（请求中断）；OSS 的 ETag 和本地 MD5 对不上算失败。
 */
export async function ossPut(c: OssConfig, key: string, stream: Readable, size: number, crc32: number, type: string): Promise<void> {
  let n = 0;
  let crc = 0;
  const md5 = crypto.createHash('md5');
  // 最后一块先扣着，CRC、长度核对通过才放出去：否则内容错了 OSS 也已经收齐字节、提交了
  let held: Buffer | null = null;
  const check = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      n += chunk.length;
      if (n > size) return cb(new Error(`文件内容比记录的长（${key}）`));
      crc = zlib.crc32(chunk, crc);
      md5.update(chunk);
      const out = held;
      held = chunk;
      cb(null, out ?? undefined);
    },
    flush(cb) {
      if (n !== size) return cb(new Error(`文件内容不完整：读到 ${n} 字节，应为 ${size}（${key}）`));
      if ((crc >>> 0) !== (crc32 >>> 0)) return cb(new Error(`文件校验码不一致，交付包可能损坏（${key}）`));
      if (held) this.push(held);
      cb();
    },
  });
  stream.on('error', (e) => check.destroy(e));
  const body = stream.pipe(check);
  const r = await send(c, 'PUT', objectUrl(c, key), key, { body, size, type, ossHeaders: { 'x-oss-meta-crc32': crcHex(crc32) } });
  stream.destroy();
  if (r.status !== 200) throw errOf(r);
  const etag = String(r.headers.etag ?? '').replace(/"/g, '').toLowerCase();
  const mine = md5.digest('hex');
  if (etag && etag !== mine) throw new OssError(0, 'ETagMismatch', `OSS 收到的内容和本地不一致（${key}），将重试`);
}

export function contentTypeOf(name: string): string {
  if (/\.wav$/i.test(name)) return 'audio/wav';
  if (/\.(txt|csv|list)$/i.test(name)) return 'text/plain; charset=utf-8';
  if (/\.jsonl?$/i.test(name)) return 'application/json';
  if (/\.xlsx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return 'application/octet-stream';
}

/** 列出某个前缀下所有对象（key → 大小），用于上传前比对目标目录。最多 limit 个，超过时 truncated = true */
export async function ossList(c: OssConfig, prefix: string, limit = 200_000): Promise<{ objects: Map<string, number>; truncated: boolean }> {
  const objects = new Map<string, number>();
  let marker = '';
  for (;;) {
    const q = new URLSearchParams({ prefix, 'max-keys': '1000', 'encoding-type': 'url', ...(marker ? { marker } : {}) });
    const r = await send(c, 'GET', new URL(`${baseUrl(c)}?${q}`), '', { timeoutMs: 60_000 });
    if (r.status !== 200) throw errOf(r);
    const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, '%20'));
    for (const m of r.text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = dec((m[1].match(/<Key>(.*?)<\/Key>/) || [])[1] ?? '');
      const size = Number((m[1].match(/<Size>(\d+)<\/Size>/) || [])[1] ?? -1);
      if (key && !key.endsWith('/')) objects.set(key, size);
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(r.text)) return { objects, truncated: false };
    if (objects.size >= limit) return { objects, truncated: true };
    const next = (r.text.match(/<NextMarker>(.*?)<\/NextMarker>/) || [])[1];
    if (!next) return { objects, truncated: true };
    marker = dec(next);
  }
}
