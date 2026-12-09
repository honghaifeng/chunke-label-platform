import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { requireAccessCode } from './auth';
import { loadUser, requireCsrfHeader } from './auth/session';
import type { Config } from './config';
import type { Db } from './db';
import { logLine, logWho, requestErrorLog, uaTag } from './log';
import { m0Router } from './m0';
import { authRouter } from './routes/auth';
import { batchesRouter } from './routes/batches';
import { corpusRouter } from './routes/corpus';
import { geoRouter, joinRouter } from './routes/join';
import { orgsRouter } from './routes/orgs';
import { workerRouter } from './routes/worker';
import { workersRouter } from './routes/workers';
import { statsRouter } from './routes/stats';
import { exportsRouter } from './routes/exports';
import { recordingsRouter } from './routes/recordings';
import { speakersRouter } from './routes/speakers';
import { tasksRouter } from './routes/tasks';
import { regionsRouter } from './routes/regions';
import { reviewRouter } from './routes/review';
import { orthographyRouter } from './routes/orthography';
import { usersRouter } from './routes/users';
import type { BlobStore } from './storage';

export interface AppCtx {
  db: Db;
  config: Config;
  store: BlobStore;
}

export function createApp(ctx: AppCtx) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback, uniquelocal');
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', async (_req, res) => {
    try {
      await ctx.db.query('select 1');
      res.json({ ok: true, database: 'ok' });
    } catch {
      res.status(503).json({ ok: false, database: 'error' });
    }
  });

  /** 前端要用的公开配置：标注平台地址（后台菜单跳转用） */
  app.get('/api/meta', (_req, res) => res.json({ labelUrl: ctx.config.labelUrl }));

  // M0 真机验证（访问口令，不走账号体系）
  app.use('/api/m0', requireAccessCode, m0Router);

  // 正式功能：账号登录 + 写操作必须带安全请求头
  app.use('/api', requireCsrfHeader, loadUser(ctx.db));
  // 接口报错打日志（带账号、浏览器），便于排查兼职反馈的问题
  app.use('/api', requestErrorLog);
  app.use('/api/auth', authRouter(ctx));
  app.use('/api/users', usersRouter(ctx));
  app.use('/api/regions/:regionId/sentences', corpusRouter(ctx));
  app.use('/api/regions/:regionId/speakers', speakersRouter(ctx));
  app.use('/api/regions/:regionId/tasks', tasksRouter(ctx));
  app.use('/api/recordings', recordingsRouter(ctx));
  app.use('/api/exports', exportsRouter(ctx));
  app.use('/api/batches', batchesRouter(ctx));
  app.use('/api/orgs', orgsRouter(ctx));
  app.use('/api/workers', workersRouter(ctx));
  app.use('/api/stats', statsRouter(ctx));
  app.use('/api/w', workerRouter(ctx));
  app.use('/api/join', joinRouter(ctx));
  app.use('/api/geo', geoRouter(ctx));
  app.use('/api/regions', regionsRouter(ctx));
  app.use('/api/review', reviewRouter(ctx));
  app.use('/api/orthography', orthographyRouter(ctx));

  app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }));

  if (existsSync(ctx.config.webDist)) {
    app.use(express.static(ctx.config.webDist, { index: false, maxAge: '1h' }));
    // 发布新版本后，没刷新的旧页面会来要旧文件名的脚本 / 样式：明确回 404，不能回 index.html（浏览器会当脚本执行报错、页面卡住）
    app.use('/assets', (_req, res) => res.status(404).type('text/plain').send('not found'));
    // 前端路由：其余路径都回 index.html
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(ctx.config.webDist, 'index.html')));
  }

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? '录音文件过大' : `上传错误：${err.message}` });
    }
    if ((err as { type?: string })?.type === 'entity.parse.failed') return res.status(400).json({ error: '请求内容不是合法 JSON' });
    logLine('error', 'api-exception', { req: `${req.method} ${req.originalUrl.split('?')[0]}`, user: logWho(req), browser: JSON.stringify(uaTag(req.get('user-agent') ?? '')) });
    console.error(err);
    res.status(500).json({ error: '服务器内部错误' });
  });

  return app;
}
