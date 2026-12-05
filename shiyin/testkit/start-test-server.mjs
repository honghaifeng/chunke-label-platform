#!/usr/bin/env node
/**
 * 启动一套独立的黑盒测试环境（不影响正式数据 data/ 和 8080 端口的服务）：
 *   - 后台 + 网页：http://localhost:8090      （数据在 data-test/）
 *   - 手机（同一 Wi-Fi，HTTPS 自签证书）：https://<电脑IP>:5174
 *
 * 任务包时限默认 0.1 小时（6 分钟），方便测“超时自动释放”。可用环境变量覆盖：
 *   PACKAGE_HOURS=12 MAX_ACTIVE_PACKAGES=2 node testkit/start-test-server.mjs
 *
 * 参数：
 *   --reset      清空测试数据（删除 data-test/）后再启动，回到“全新安装”状态
 *   --no-https   不启动手机用的 HTTPS 入口
 *   --strict-dedup  按正式规则拒收完全相同的音频（默认测试环境不拒收，见下）
 *
 * 用之前先构建一次：npm.cmd run build
 */
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const dataDir = path.resolve(root, process.env.TEST_DATA_DIR ?? 'data-test');
const PORT = process.env.TEST_PORT ?? '8090';
const HTTPS_PORT = process.env.TEST_HTTPS_PORT ?? '5174';
/** 测试环境专用的初始管理员密码（只对全新的 data-test 生效，首次登录必须改） */
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? 'TestAdmin001';

const serverEntry = path.join(root, 'packages/server/dist/index.mjs');
const webDist = path.join(root, 'packages/web/dist/index.html');
if (!existsSync(serverEntry) || !existsSync(webDist)) {
  console.error('还没构建。请先在仓库根目录运行：npm.cmd run build');
  process.exit(1);
}
if (args.has('--reset') && existsSync(dataDir)) {
  rmSync(dataDir, { recursive: true, force: true });
  console.log('已清空测试数据 data-test/');
}
const fresh = !existsSync(process.env.SHIYIN_DB || path.join(dataDir, 'shiyin.db'));

const env = {
  ...process.env,
  NODE_ENV: 'test-blackbox',
  PORT,
  DATA_DIR: dataDir,
  PACKAGE_HOURS: process.env.PACKAGE_HOURS ?? '0.1',
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD,
  COOKIE_SECURE: '0',
  // Chrome 假麦克风循环播放同一个文件，两次录音可能完全相同；测试环境默认不判“音频重复”。加 --strict-dedup 恢复正式规则
  SKIP_AUDIO_DEDUP: args.has('--strict-dedup') ? '0' : '1',
};
// 默认用测试目录里自己的库；联调标注平台时设 SHIYIN_DB 指向平台的 data/chunke.db（或它的副本）
env.SHIYIN_DB = process.env.SHIYIN_DB || path.join(dataDir, 'shiyin.db');

const children = [];
function run(name, cmd, argv, opts) {
  const p = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  const tag = `[${name}] `;
  p.stdout.on('data', (d) => process.stdout.write(String(d).replace(/^(?=.)/gm, tag)));
  p.stderr.on('data', (d) => process.stderr.write(String(d).replace(/^(?=.)/gm, tag)));
  p.on('exit', (code) => {
    console.log(`${tag}已退出（${code}）`);
    if (name === 'server') shutdown(code ?? 1);
  });
  children.push(p);
  return p;
}
function shutdown(code = 0) {
  for (const c of children) if (c.exitCode === null) c.kill();
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('server', process.execPath, [serverEntry], { cwd: root, env });

if (!args.has('--no-https')) {
  const vite = path.join(root, 'node_modules/vite/bin/vite.js');
  run('https', process.execPath, [vite, 'preview', '--mode', 'lan', '--host', '0.0.0.0', '--port', HTTPS_PORT, '--strictPort', '--bypass-lock'], {
    cwd: path.join(root, 'packages/web'),
    env: { ...process.env, SERVER_PORT: PORT },
  });
}

const ips = Object.entries(networkInterfaces())
  .filter(([name]) => !/vEthernet|WSL|VirtualBox|VMware|Hyper-V/i.test(name))
  .flatMap(([, list]) => list ?? [])
  .filter((i) => i.family === 'IPv4' && !i.internal && !/^169\.254\./.test(i.address))
  .map((i) => i.address);
setTimeout(() => {
  console.log(`
==================== 拾音 · 黑盒测试环境 ====================
后台（电脑浏览器）  http://localhost:${PORT}/admin
兼职端（电脑模拟）  http://localhost:${PORT}/w
${args.has('--no-https') ? '' : ips.map((ip) => `手机（同一 Wi-Fi）  https://${ip}:${HTTPS_PORT}   （证书是自签的，首次选“继续访问”）`).join('\n')}
数据目录            ${dataDir}${fresh ? '（全新）' : ''}
任务包时限          ${env.PACKAGE_HOURS} 小时${Number(env.PACKAGE_HOURS) < 1 ? `（${Math.round(Number(env.PACKAGE_HOURS) * 60)} 分钟）` : ''}
音频重复拒收        ${env.SKIP_AUDIO_DEDUP === '1' ? '关（测试环境，方便用假麦克风）' : '开（正式规则）'}
初始管理员          admin / ${ADMIN_PASSWORD}${fresh ? '（首次登录要求改密码）' : '（已改过密码的话用改后的）'}
按 Ctrl+C 停止。加 --reset 可清空数据重来。
=============================================================
`);
}, 2500);
