/**
 * 发布后旧页面要旧文件名的脚本：/assets 下不存在的文件回 404，不能回 index.html；前端路由照常回 index.html。
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { openDb } from '../src/db';
import { LocalStore } from '../src/storage';

let base = '';
let close: () => Promise<void>;

beforeAll(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shiyin-static-'));
  const web = path.join(dir, 'web');
  await mkdir(path.join(web, 'assets'), { recursive: true });
  await writeFile(path.join(web, 'index.html'), '<!doctype html><div id="app"></div>');
  await writeFile(path.join(web, 'assets', 'index-NEW.js'), 'console.log(1)');
  const config = { ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'Admin12345' } as NodeJS.ProcessEnv), webDist: web };
  const db = await openDb();
  const server = createApp({ db, config, store: new LocalStore(path.join(dir, 'files')) }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = async () => {
    server.close();
    await db.close();
  };
});
afterAll(async () => { await close(); });

describe('静态文件', () => {
  it('新版本的脚本正常返回；旧文件名 404；前端路由回 index.html', async () => {
    const ok = await fetch(`${base}/assets/index-NEW.js`);
    expect(ok.status).toBe(200);
    const old = await fetch(`${base}/assets/Package-OLD.js`);
    expect(old.status).toBe(404);
    expect(old.headers.get('content-type')).toContain('text/plain');
    const page = await fetch(`${base}/w/p/3`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('id="app"');
  });
});
