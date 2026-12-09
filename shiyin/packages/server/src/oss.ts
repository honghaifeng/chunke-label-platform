/**
 * 阿里云 OSS 最小客户端：V1 签名的 PUT（流式上传）和 HEAD。不依赖 ali-oss。
 * 只用于把交付包逐个文件传到甲方 bucket。密钥只在内存里用来签名，不写日志。
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import type { OssConfig } from './config';

export function ossConfigured(c: OssConfig): boolean {
  return !!(c.accessKeyId && c.accessKeySecret && c.bucket && c.endpoint);
}

/** 对象地址：正式是 https://bucket.endpoint/key；测试 endpoint 写成 http://host:port 时用路径风格 http://host:port/bucket/key */
function target(c: OssConfig, key: string): { url: URL; https: boolean } {
  const encoded = key.split('/').map(encodeURIComponent).join('/');
  if (/^https?:\/\//.test(c.endpoint)) {
    const u = new URL(c.endpoint);
    return { url: new URL(`${u.origin}/${c.bucket}/${encoded}`), https: u.protocol === 'https:' };
  }
  return { url: new URL(`https://${c.bucket}.${c.endpoint}/${encoded}`), https: true };
}

export function ossSign(secret: string, verb: string, contentMd5: string, contentType: string, date: string, bucket: string, key: string): string {
  return crypto.createHmac('sha1', secret).update(`${verb}\n${contentMd5}\n${contentType}\n${date}\n/${bucket}/${key}`).digest('base64');
}

export class OssError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function request(c: OssConfig, verb: 'PUT' | 'HEAD', key: string, body?: { stream: Readable; size: number; type: string }, timeoutMs = 120_000) {
  const { url, https: tls } = target(c, key);
  const date = new Date().toUTCString();
  const type = body?.type ?? '';
  const headers: Record<string, string | number> = {
    Date: date,
    Authorization: `OSS ${c.accessKeyId}:${ossSign(c.accessKeySecret, verb, '', type, date, c.bucket, key)}`,
  };
  if (body) {
    headers['Content-Type'] = type;
    headers['Content-Length'] = body.size;
  }
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = (tls ? https : http).request(url, { method: verb, headers, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (text.length < 4000) text += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('OSS 请求超时')));
    req.on('error', reject);
    if (body) {
      body.stream.on('error', (e) => req.destroy(e));
      body.stream.pipe(req);
    } else req.end();
  });
}

function errOf(r: { status: number; text: string; headers: http.IncomingHttpHeaders }): OssError {
  const code = (r.text.match(/<Code>(.*?)<\/Code>/) || [])[1] ?? (r.status === 403 ? 'AccessDenied' : 'HTTP' + r.status);
  const msg = (r.text.match(/<Message>(.*?)<\/Message>/) || [])[1] ?? '';
  return new OssError(r.status, code, `OSS ${r.status} ${code}${msg ? ' ' + msg : ''}`);
}

/** 对象大小；不存在返回 null */
export async function ossHeadSize(c: OssConfig, key: string): Promise<number | null> {
  const r = await request(c, 'HEAD', key, undefined, 30_000);
  if (r.status === 404) return null;
  if (r.status !== 200) throw errOf(r);
  return Number(r.headers['content-length'] ?? -1);
}

export async function ossPut(c: OssConfig, key: string, stream: Readable, size: number, type: string): Promise<void> {
  const r = await request(c, 'PUT', key, { stream, size, type });
  if (r.status !== 200) throw errOf(r);
}

export function contentTypeOf(name: string): string {
  if (/\.wav$/i.test(name)) return 'audio/wav';
  if (/\.(txt|csv|list)$/i.test(name)) return 'text/plain; charset=utf-8';
  if (/\.json$/i.test(name)) return 'application/json';
  if (/\.xlsx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return 'application/octet-stream';
}
