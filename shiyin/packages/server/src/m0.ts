/**
 * M0 真机验证接口：收测试录音和实测报告，服务端复核 WAV，列出结果。
 * 数据直接落在 DATA_DIR/m0/{id}.wav 和 {id}.json，M1 起改为数据库 + OSS。
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import {
  analyze,
  DEFAULT_QC_CONFIG,
  decodeWav,
  M0_TEST_ITEMS,
  type Analysis,
  type M0Report,
  type M0ServerCheck,
  type M0StoredReport,
} from '@shiyin/shared';
import { config } from './config';

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dir = () => path.join(config.dataDir, 'm0');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxWavBytes, files: 1, fields: 4, fieldSize: 512 * 1024 },
});

export const m0Router = Router();

m0Router.post('/reports', upload.single('wav'), async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: '缺少 wav 文件' });
  let report: M0Report;
  try {
    report = JSON.parse(String(req.body?.report ?? ''));
  } catch {
    return res.status(400).json({ error: 'report 不是合法 JSON' });
  }
  const invalid = validateReport(report);
  if (invalid) return res.status(400).json({ error: invalid });

  await mkdir(dir(), { recursive: true });
  const jsonPath = path.join(dir(), `${report.id}.json`);
  // 上传队列会重试，同一 id 只保存一次
  if (await exists(jsonPath)) return res.json({ id: report.id, duplicate: true });

  const server = checkWav(new Uint8Array(file.buffer.buffer, file.buffer.byteOffset, file.buffer.byteLength), report.final);
  const stored: M0StoredReport = { ...report, server };
  await writeFile(path.join(dir(), `${report.id}.wav`), file.buffer);
  await writeFile(jsonPath, JSON.stringify(stored));
  res.json({ id: report.id, server });
});

m0Router.get('/reports', async (_req, res) => {
  await mkdir(dir(), { recursive: true });
  const names = (await readdir(dir())).filter((n) => n.endsWith('.json'));
  const list: M0StoredReport[] = [];
  for (const n of names) {
    try {
      list.push(JSON.parse(await readFile(path.join(dir(), n), 'utf8')));
    } catch {
      /* 跳过损坏的文件 */
    }
  }
  list.sort((a, b) => b.clientCreatedAt.localeCompare(a.clientCreatedAt));
  res.json(list);
});

m0Router.get('/reports/:id/audio', async (req, res) => {
  const id = req.params.id;
  if (!ID_RE.test(id)) return res.status(400).json({ error: 'id 格式不正确' });
  const p = path.join(dir(), `${id}.wav`);
  if (!(await exists(p))) return res.status(404).json({ error: '录音不存在' });
  res.type('audio/wav').sendFile(p);
});

function validateReport(r: M0Report): string | null {
  if (!r || typeof r !== 'object') return 'report 为空';
  if (typeof r.id !== 'string' || !ID_RE.test(r.id)) return 'id 必须是 UUID';
  if (!M0_TEST_ITEMS.some((i) => i.key === r.testItem)) return '未知的测试项';
  if (typeof r.tester !== 'string' || !r.tester.trim() || r.tester.length > 50) return '测试人不能为空';
  if (typeof r.deviceLabel !== 'string' || !r.deviceLabel.trim() || r.deviceLabel.length > 200) return '机型不能为空';
  if (!r.final || !r.raw || !r.audio || !r.processing) return '报告字段不完整';
  return null;
}

/** 复核：格式是否为 16k/16bit/单声道/PCM，再用同一套代码重新分析，和手机端结果对比 */
export function checkWav(bytes: Uint8Array, client: Analysis): M0ServerCheck {
  const base = {
    receivedAt: new Date().toISOString(),
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  try {
    const wav = decodeWav(bytes);
    const fmtProblems: string[] = [];
    if (!wav.isPcm) fmtProblems.push('不是 PCM');
    if (wav.sampleRate !== DEFAULT_QC_CONFIG.targetSampleRate) fmtProblems.push(`采样率 ${wav.sampleRate}`);
    if (wav.bitsPerSample !== 16) fmtProblems.push(`位深 ${wav.bitsPerSample}`);
    if (wav.channels !== 1) fmtProblems.push(`${wav.channels} 声道`);

    const analysis = analyze(wav.samples, wav.sampleRate);
    const mismatches: string[] = [...fmtProblems.map((p) => `格式：${p}`)];
    const diff = (label: string, a: number, b: number, tol: number, unit: string) => {
      if (Math.abs(a - b) > tol) mismatches.push(`${label}：手机 ${a.toFixed(3)}${unit}，服务端 ${b.toFixed(3)}${unit}`);
    };
    diff('有效时长', client.voiceSec, analysis.voiceSec, 0.05, 's');
    diff('开头留白', client.headSilenceMs, analysis.headSilenceMs, 30, 'ms');
    diff('结尾留白', client.tailSilenceMs, analysis.tailSilenceMs, 30, 'ms');
    const clientBlock = client.issues.some((i) => i.level === 'block');
    const serverBlock = analysis.issues.some((i) => i.level === 'block');
    if (clientBlock !== serverBlock) mismatches.push(`结论不一致：手机${clientBlock ? '不通过' : '通过'}，服务端${serverBlock ? '不通过' : '通过'}`);

    return {
      ...base,
      wav: { formatTag: wav.formatTag, isPcm: wav.isPcm, channels: wav.channels, sampleRate: wav.sampleRate, bitsPerSample: wav.bitsPerSample, durationSec: wav.durationSec },
      error: null,
      analysis,
      passed: fmtProblems.length === 0 && !serverBlock,
      mismatches,
    };
  } catch (err) {
    return { ...base, wav: null, error: (err as Error).message, analysis: null, passed: false, mismatches: [] };
  }
}

async function exists(p: string) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
