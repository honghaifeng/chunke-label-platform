#!/usr/bin/env node
/**
 * 打开一个“手机大小”的 Chrome 窗口当作兼职的手机，用假麦克风录音（不需要真麦克风、不需要真手机）。
 * 每个名字一个独立的浏览器配置（登录状态互不影响），可以同时开好几个兼职：
 *
 *   node testkit/open-worker-chrome.mjs W1
 *   node testkit/open-worker-chrome.mjs W2 http://localhost:8090/join/邀请码
 *   node testkit/open-worker-chrome.mjs W3 --ask-mic      不自动允许麦克风（用来测“拒绝麦克风权限”）
 *   node testkit/open-worker-chrome.mjs W1 --reset         清掉这个兼职浏览器的登录状态和缓存
 *   node testkit/open-worker-chrome.mjs W7 --edge          用 Edge 打开（兼容性测试）
 *
 * 假麦克风循环播放 testkit/private/wav/fake-mic.wav（安静 4 秒、说约 3 秒）。
 * 要先运行过 node testkit/make-materials.mjs。默认找 Chrome，找不到就用 Edge。
 */
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const name = (args.find((a) => !a.startsWith('--') && !/^https?:/.test(a)) ?? 'W1').replace(/[^\w-]/g, '');
const url = args.find((a) => /^https?:/.test(a)) ?? 'http://localhost:8090/w';
const wav = path.join(here, 'private', 'wav', 'fake-mic.wav');
if (!existsSync(wav)) {
  console.error('找不到 fake-mic.wav。请先运行：node testkit/make-materials.mjs');
  process.exit(1);
}
const browsers = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];
const exe = (args.includes('--edge') ? browsers.filter((b) => /msedge/.test(b)) : browsers).find((b) => existsSync(b));
if (!exe) {
  console.error('没找到 Chrome 或 Edge');
  process.exit(1);
}
const profile = path.join(tmpdir(), `shiyin-worker-${name}`);
if (args.includes('--reset')) rmSync(profile, { recursive: true, force: true });

const flags = [
  `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check',
  '--window-size=430,932',
  '--use-fake-device-for-media-stream',
  `--use-file-for-fake-audio-capture=${wav}`,
  ...(args.includes('--ask-mic') ? [] : ['--use-fake-ui-for-media-stream']),
  `--app=${url}`,
];
spawn(exe, flags, { detached: true, stdio: 'ignore' }).unref();
console.log(`已打开兼职浏览器 ${name}（${path.basename(exe)}，${args.includes('--ask-mic') ? '会询问麦克风权限' : '自动允许麦克风'}）：${url}`);
console.log('提示：窗口就是手机界面；需要断网测试时按 F12 → Network → 选 Offline。');
