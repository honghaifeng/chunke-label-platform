#!/usr/bin/env node
/**
 * 模拟兼职录音（不需要麦克风）：登录 → 领任务包 → 按指定类型逐句上传录音 → 提交。
 * 只用 Node 自带功能，不需要安装依赖。默认连测试环境 http://localhost:8090。
 *
 * 用法（在仓库根目录运行）：
 *   node testkit/sim-worker.mjs wav [--out testkit/private/wav]
 *       生成每种类型的样例 WAV（以及 Chrome 假麦克风用的 fake-mic.wav），并列出预期机检结果
 *   node testkit/sim-worker.mjs status --phone 13900000001 --password Worker123
 *       看自己的任务包
 *   node testkit/sim-worker.mjs fill --phone 13900000001 --password Worker123 [--claim] [--package 12]
 *                                    [--kind good] [--count 5] [--force] [--submit]
 *       给进行中的任务包（或 --package 指定的、--claim 先领一个）逐句上传录音。
 *       --kind 可以是一种，也可以是逗号分隔的多种（按句轮流用），如 --kind good,short,silence
 *       --count 只录前 N 句；--force 机检不过时强制提交；--submit 全部录完后提交任务包
 *   node testkit/sim-worker.mjs one --phone ... --password ... --sentence 345 --kind short [--force]
 *       给某一句上传一条；加 --seed 7 固定音频内容（同一个 seed 再传一次应被拒收为“音频重复”，测试环境需用 --strict-dedup 启动）
 *
 * 通用参数：--url http://localhost:8090
 */
import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { encodeWav, fakeMicSamples, KINDS, wavFor } from './lib/wav.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const BASE = String(opt('url', 'http://localhost:8090')).replace(/\/$/, '');

let cookie = '';
async function call(method, url, body, form) {
  const headers = { 'x-shiyin': '1', ...(cookie ? { cookie } : {}) };
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + url, { method, headers, body: payload });
  const set = res.headers.getSetCookie?.() ?? [];
  for (const c of set) if (c.startsWith('sy_sid=')) cookie = c.split(';')[0];
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

async function login() {
  const phone = opt('phone');
  const password = opt('password');
  if (!phone || !password) fail('需要 --phone 和 --password（兼职注册时用的手机号和密码）');
  const r = await call('POST', '/api/auth/login', { username: String(phone), password: String(password) });
  if (r.status !== 200) fail(`登录失败（${r.status}）：${r.data?.error ?? r.data}`);
  console.log(`已登录：${r.data.user.displayName}（${phone}）`);
}

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

const kindsOf = () => String(opt('kind', 'good')).split(',').map((k) => k.trim()).filter(Boolean);
for (const k of kindsOf()) if (!KINDS[k]) fail(`未知类型 ${k}。可选：${Object.keys(KINDS).join(' ')}`);

async function upload(sentenceId, kind, forced) {
  // 默认每条随机内容；--seed 固定内容（同一个 seed 两次上传 = 完全相同的音频，用来测“音频重复”拒收）
  const wav = wavFor(kind, opt('seed') ? Number(opt('seed')) : randomInt(1, 2 ** 31));
  const f = new FormData();
  f.append('meta', JSON.stringify({
    id: randomUUID(), sentenceId, speakerId: 0, transcript: '', noiseScene: '无', forced,
    clientCreatedAt: new Date().toISOString(), clientAnalysis: null, device: { ua: 'sim-worker' },
  }));
  f.append('wav', new Blob([wav]), 'a.wav');
  const r = await call('POST', '/api/recordings', undefined, f);
  const issues = (r.data?.issues ?? []).map((i) => `${i.level === 'block' ? '✗' : '!'}${i.code}`).join(' ');
  const tag = r.status === 200 ? `${r.data.status}${r.data.forced ? '（强制提交）' : ''}` : `HTTP ${r.status} ${r.data?.code ?? ''} ${r.data?.error ?? ''}`;
  console.log(`  句 ${sentenceId} ← ${kind.padEnd(9)} ${tag} ${issues}`);
  return r;
}

async function myPackage() {
  const list = (await call('GET', '/api/w/packages')).data;
  if (opt('package')) return Number(opt('package'));
  let p = list.mine?.find((x) => x.status === 'claimed');
  if (!p && opt('claim')) {
    const a = list.available?.[0];
    if (!a) fail('没有可领的任务包（家乡区县没有已发布的任务包，或都被领完了）');
    const c = await call('POST', `/api/w/packages/${a.id}/claim`);
    if (c.status !== 200) fail(`领取失败（${c.status}）：${c.data?.error}`);
    console.log(`已领取：${a.batchName} · ${a.county} · 第 ${a.seq} 包（${a.size} 句）`);
    p = a;
  }
  if (!p) fail('没有进行中的任务包。加 --claim 自动领一个，或用 --package 指定');
  return p.id;
}

async function main() {
  if (cmd === 'wav') {
    const out = path.resolve(String(opt('out', 'testkit/private/wav')));
    mkdirSync(out, { recursive: true });
    for (const [k, v] of Object.entries(KINDS)) {
      writeFileSync(path.join(out, `${k}.wav`), wavFor(k, 1));
      console.log(`${`${k}.wav`.padEnd(14)} ${v.label.padEnd(18)} 预期：${v.expect === 'pass' ? '通过' : `不通过${v.forceable ? '（可强制提交）' : '（不能强制提交）'}`} ${v.codes.join(' ')}`);
    }
    writeFileSync(path.join(out, 'fake-mic.wav'), encodeWav(fakeMicSamples()));
    console.log(`fake-mic.wav   Chrome 假麦克风用（安静 4 秒、说约 3 秒，循环）\n已写入 ${out}`);
    return;
  }
  if (!['status', 'fill', 'one'].includes(cmd)) {
    console.log('用法见文件开头注释：node testkit/sim-worker.mjs wav|status|fill|one ...');
    process.exit(cmd ? 1 : 0);
  }
  await login();
  if (cmd === 'status') {
    const d = (await call('GET', '/api/w/packages')).data;
    console.log(`家乡：${d.home.province}${d.home.city}${d.home.county}  可领 ${d.available.length} 个  时限 ${d.packageHours} 小时`);
    for (const p of d.mine) console.log(`  #${p.id} ${p.batchName} · ${p.county} · 第 ${p.seq} 包  ${p.status}  ${p.recorded}/${p.size}${p.deadlineAt ? `  截止 ${new Date(p.deadlineAt).toLocaleString('zh-CN')}` : ''}`);
    for (const l of d.lost) console.log(`  （${l.outcome}）${l.batchName} · ${l.county} · 第 ${l.seq} 包`);
    return;
  }
  if (cmd === 'one') {
    const sid = Number(opt('sentence'));
    if (!sid) fail('需要 --sentence 句子编号');
    const r = await upload(sid, kindsOf()[0], !!opt('force'));
    process.exit(r.status === 200 ? 0 : 2);
  }
  // fill
  const pid = await myPackage();
  const d = await call('GET', `/api/w/packages/${pid}`);
  if (d.status !== 200) fail(`打不开任务包 #${pid}：${d.data?.error}`);
  const todo = d.data.items.filter((it) => it.status !== 'done');
  const count = Number(opt('count', todo.length));
  const kinds = kindsOf();
  console.log(`任务包 #${pid}：共 ${d.data.items.length} 句，还剩 ${todo.length} 句，本次录 ${Math.min(count, todo.length)} 句`);
  let ok = 0;
  for (const [i, it] of todo.slice(0, count).entries()) {
    const r = await upload(it.sentenceId, kinds[i % kinds.length], !!opt('force'));
    if (r.status === 200 && (r.data.status === 'pending_review' || r.data.status === 'approved')) ok++;
    if (r.data?.code === 'package_lost') fail('任务包已不在你名下（超时或被收回），停止');
  }
  console.log(`完成：${ok} 句有效`);
  if (opt('submit')) {
    const s = await call('POST', `/api/w/packages/${pid}/submit`);
    console.log(s.status === 200 ? '✓ 已提交任务包，等待审核' : `✗ 提交失败（${s.status}）：${s.data?.error}`);
  }
}

main().catch((err) => fail(err.stack ?? String(err)));
