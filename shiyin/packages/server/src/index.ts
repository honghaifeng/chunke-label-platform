import { existsSync } from 'node:fs';
import path from 'node:path';
import { createApp } from './app';
import { recoverExports } from './routes/exports';
import { purgeExports } from './export/cleanup';
import { expireOverdue } from './packageLife';
import { config } from './config';
import { openDb } from './db';
import { seedAdmin } from './seed';
import { LocalStore } from './storage';

const db = await openDb({ file: config.dbFile });
const store = new LocalStore(path.join(config.dataDir, 'files'));
const seeded = await seedAdmin(db, config);
if (seeded) {
  if (seeded.password) console.log(`[shiyin] 已创建初始管理员：${seeded.username}  初始密码：${seeded.password}（首次登录须修改）`);
  else console.log(`[shiyin] 已把标注平台账号 ${seeded.username} 设为拾音管理员（沿用平台密码）`);
}

await recoverExports({ db, config, store });
const app = createApp({ db, config, store });
// 每分钟释放一次超时没提交的任务包
setInterval(() => void expireOverdue(db).catch((err) => console.error('[expire]', err)), 60_000).unref();
// 每小时清理一次到期、作废的导出 zip（启动时先清一次）
const purge = () => void purgeExports(db, config.dataDir, config.exportKeepDays).catch((err) => console.error('[purge]', err));
purge();
setInterval(purge, 3_600_000).unref();
const server = app.listen(config.port, () => {
  console.log(`[shiyin] listening on :${config.port}  db=${db.file}  data=${config.dataDir}  web=${existsSync(config.webDist) ? config.webDist : '(未构建)'}`);
  if (!config.accessCode) console.warn('[shiyin] ACCESS_CODE 未设置，M0 接口不校验口令——只应在本机开发时这样做');
});

async function shutdown() {
  server.close();
  await db.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
