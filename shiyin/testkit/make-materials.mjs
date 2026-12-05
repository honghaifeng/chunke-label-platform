#!/usr/bin/env node
/**
 * 生成黑盒测试素材到 testkit/private/（不进 git）：
 *   需求包/合成-十堰230/        十堰 3 个区县：竹溪 230 句（切 3 包：100/100/30）、竹山 100 句、房县 20 句
 *   需求包/合成-十堰230.zip     同上，zip 版
 *   需求包/合成-部分重复/       竹溪 80 句：前 50 句与“合成-十堰230”相同，后 30 句是新的
 *   需求包/坏包/                有坏行（非 JSON、缺字段、地区不一致）+ 无关文件
 *   需求包/没有jsonl/           只有一个说明文件
 *   需求包/压缩格式不支持.7z     伪造的 7z（应提示改用 zip 或文件夹）
 *   片区配置示例.xlsx           与 testkit/片区配置示例.csv 内容相同
 *   wav/                        各种机检情况的样例录音 + Chrome 假麦克风用的 fake-mic.wav
 * 甲方真实样例“试录-春客11-16”不在这里生成：用 --sample <目录> 指定时复制到 需求包/ 下。
 *
 * 用法（仓库根目录）：node testkit/make-materials.mjs [--sample <试录-春客11-16 所在目录>]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWav, fakeMicSamples, KINDS, wavFor } from './lib/wav.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../packages/server/package.json'));
const AdmZip = require('adm-zip');
const ExcelJS = require('exceljs');

const out = path.join(here, 'private');
const pk = path.join(out, '需求包');
// 只清掉本脚本生成的素材；已复制进来的甲方真实样例保留
mkdirSync(pk, { recursive: true });
for (const n of ['合成-十堰230', '合成-十堰230.zip', '合成-部分重复', '坏包', '没有jsonl', '压缩格式不支持.7z']) rmSync(path.join(pk, n), { recursive: true, force: true });

const TOPICS = ['今天天气还不错', '明天要去赶集买菜', '娃娃放学回来了', '屋里来客了快烧水', '这条路下雨就不好走', '过年要回老家吃团年饭', '田里的苞谷熟了', '隔壁家的狗又在叫'];
function line(p, c, k, text, mandarin) {
  return JSON.stringify({
    audio_id: '', audio_path: '', duration: null,
    segments: [{
      segment_id: null, start_time: null, end_time: null,
      raw_transcript: text, transcript: text, standardized_text: mandarin,
      extra_info: { language: '西南官话', gender: '', area: '', age: null, 省级: p, 地级: c, '区/县级': k, 噪音场景: '' },
    }],
  });
}
const sentence = (county, i) => [`${county}合成第${i}句，${TOPICS[i % TOPICS.length]}。`, `（普通话）${county}第${i}句，${TOPICS[i % TOPICS.length]}。`];
function county(dir, file, p, c, k, from, to) {
  mkdirSync(dir, { recursive: true });
  const lines = [];
  for (let i = from; i <= to; i++) lines.push(line(p, c, k, ...sentence(k, i)));
  writeFileSync(path.join(dir, file), lines.join('\n') + '\n');
}

// 合成-十堰230
const s230 = path.join(pk, '合成-十堰230');
county(path.join(s230, 'shiyan/zhuxixian'), 'hubei_shiyan_zhuxixian_metadata.jsonl', '湖北省', '十堰市', '竹溪县', 1, 230);
county(path.join(s230, 'shiyan/zhushanxian'), 'hubei_shiyan_zhushanxian_metadata.jsonl', '湖北省', '十堰市', '竹山县', 1, 100);
county(path.join(s230, 'shiyan/fangxian'), 'hubei_shiyan_fangxian_metadata.jsonl', '湖北省', '十堰市', '房县', 1, 20);
const zip = new AdmZip();
zip.addLocalFolder(s230, '合成-十堰230');
zip.writeZip(path.join(pk, '合成-十堰230.zip'));

// 合成-部分重复：竹溪 1~50（重复）+ 231~260（新）
const dup = path.join(pk, '合成-部分重复', 'shiyan/zhuxixian');
mkdirSync(dup, { recursive: true });
const dupLines = [];
for (let i = 1; i <= 50; i++) dupLines.push(line('湖北省', '十堰市', '竹溪县', ...sentence('竹溪县', i)));
for (let i = 231; i <= 260; i++) dupLines.push(line('湖北省', '十堰市', '竹溪县', ...sentence('竹溪县', i)));
writeFileSync(path.join(dup, 'hubei_shiyan_zhuxixian_metadata.jsonl'), dupLines.join('\n') + '\n');

// 坏包：郧西 10 句好的 + 3 行坏的 + 1 个无关文件
const bad = path.join(pk, '坏包', 'shiyan/yunxixian');
mkdirSync(bad, { recursive: true });
const badLines = [];
for (let i = 1; i <= 10; i++) badLines.push(line('湖北省', '十堰市', '郧西县', ...sentence('郧西县', i)));
badLines.splice(3, 0, '{这一行不是合法的 JSON');
badLines.splice(6, 0, JSON.stringify({ audio_id: '', segments: [{ raw_transcript: '缺普通话文本的一行', extra_info: { 省级: '湖北省', 地级: '十堰市', '区/县级': '郧西县', language: '西南官话' } }] }));
badLines.push(line('湖北省', '十堰市', '竹山县', '这一行地区写成了竹山县', '这一行地区写成了竹山县'));
writeFileSync(path.join(bad, 'hubei_shiyan_yunxixian_metadata.jsonl'), badLines.join('\n') + '\n');
writeFileSync(path.join(pk, '坏包', '说明.txt'), '这个文件应被忽略\n');

mkdirSync(path.join(pk, '没有jsonl'), { recursive: true });
writeFileSync(path.join(pk, '没有jsonl', '说明.txt'), '这里没有 metadata.jsonl\n');
writeFileSync(path.join(pk, '压缩格式不支持.7z'), Buffer.from('377abcaf271c000400000000', 'hex'));

// 甲方真实样例
const sample = process.argv.includes('--sample') ? process.argv[process.argv.indexOf('--sample') + 1] : '';
if (sample && existsSync(sample)) {
  cpSync(sample, path.join(pk, path.basename(sample)), { recursive: true });
  console.log(`已复制真实样例：${path.basename(sample)}`);
}

// 片区配置示例.xlsx（和 csv 同内容）
const csv = readFileSync(path.join(here, '片区配置示例.csv'), 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/).map((l) => l.split(','));
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet('片区');
for (const r of csv) ws.addRow(r);
await wb.xlsx.writeFile(path.join(out, '片区配置示例.xlsx'));

// 样例录音
const wdir = path.join(out, 'wav');
mkdirSync(wdir, { recursive: true });
for (const k of Object.keys(KINDS)) writeFileSync(path.join(wdir, `${k}.wav`), wavFor(k, 1));
writeFileSync(path.join(wdir, 'fake-mic.wav'), encodeWav(fakeMicSamples()));

console.log(`测试素材已生成到 ${out}`);
