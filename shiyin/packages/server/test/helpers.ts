import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { openDb } from '../src/db';
import { seedAdmin } from '../src/seed';
import { LocalStore } from '../src/storage';

/** 起一个完整的服务（内存数据库 + 临时目录），返回带 Cookie 的请求客户端 */
export async function startTestServer() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shiyin-test-'));
  const config = { ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'Admin12345' } as NodeJS.ProcessEnv), webDist: path.join(dir, 'no-web') };
  const db = await openDb();
  await seedAdmin(db, config);
  const store = new LocalStore(path.join(dir, 'files'));
  const app = createApp({ db, config, store });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  function client() {
    let cookie = '';
    async function call(method: string, url: string, body?: unknown, opts: { csrf?: boolean; form?: FormData } = {}) {
      const headers: Record<string, string> = {};
      if (cookie) headers.cookie = cookie;
      if (opts.csrf !== false) headers['x-shiyin'] = '1';
      let payload: BodyInit | undefined;
      if (opts.form) payload = opts.form;
      else if (body !== undefined) {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const res = await fetch(base + url, { method, headers, body: payload });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { json = text; }
      return { status: res.status, body: json };
    }
    return {
      get: (u: string) => call('GET', u),
      post: (u: string, b?: unknown, o?: { csrf?: boolean; form?: FormData }) => call('POST', u, b, o),
      patch: (u: string, b?: unknown) => call('PATCH', u, b),
      del: (u: string) => call('DELETE', u),
      /** 原始响应（下载文件用），带上当前会话 */
      raw: (u: string, headers: Record<string, string> = {}) => fetch(base + u, { headers: { ...headers, ...(cookie ? { cookie } : {}) } }),
      /** 登录并（如需要）完成首次改密码 */
      async login(username: string, password: string, newPassword?: string) {
        const r = await call('POST', '/api/auth/login', { username, password });
        if (r.status !== 200) throw new Error(`login failed: ${JSON.stringify(r.body)}`);
        if (r.body.user.mustChangePassword && newPassword) {
          const c = await call('POST', '/api/auth/change-password', { oldPassword: password, newPassword });
          if (c.status !== 200) throw new Error(`change pw failed: ${JSON.stringify(c.body)}`);
        }
        return r.body.user;
      },
    };
  }

  return { base, db, store, config, client, close: async () => { server.close(); await db.close(); await rm(dir, { recursive: true, force: true }).catch(() => {}); } };
}
