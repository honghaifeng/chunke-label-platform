/**
 * 按规划打 zip：WAV 不压缩（压缩率很低还费时间），文本压缩。archiver 自动处理 >4GB 的 ZIP64。
 */
import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import ExcelJS from 'exceljs';
import type { BlobStore } from '../storage';
import type { ExportPlan } from './plan';

/** 打包只需要这几样：交付包和按批次导出的语音包都满足 */
export type ZipPlan = Pick<ExportPlan, 'root' | 'texts' | 'items' | 'speakerSheet'>;

/** JSONL 不能带 BOM（《交付格式》校验准则 5）；给人看的 CSV 保留 BOM，Excel 才不乱码 */
const encode = (path: string, s: string) => Buffer.from(path.endsWith('.jsonl') ? s.replace(/^﻿/, '') : s, 'utf8');

export async function buildZip(
  plan: ZipPlan,
  store: BlobStore,
  outFile: string,
  opts: { speakerSheet: boolean },
  onProgress: (ratio: number) => void = () => {},
): Promise<{ bytes: number }> {
  await mkdir(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.part`;
  const out = createWriteStream(tmp);
  const zip = new ZipArchive({ zlib: { level: 6 } });
  const done = new Promise<void>((resolve, reject) => {
    out.on('close', () => resolve());
    out.on('error', reject);
    zip.on('error', reject);
    zip.on('warning', (err) => reject(err));
  });
  zip.pipe(out);

  const totalIn = plan.items.reduce((s, i) => s + i.bytes, 0) || 1;
  zip.on('progress', (p) => onProgress(Math.min(0.99, p.fs.processedBytes / totalIn)));

  for (const t of plan.texts) zip.append(encode(t.path, t.content), { name: t.path });

  if (opts.speakerSheet && plan.speakerSheet.length) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('发音人信息');
    const headers = Object.keys(plan.speakerSheet[0]);
    ws.addRow(headers);
    for (const r of plan.speakerSheet) ws.addRow(headers.map((h) => r[h]));
    ws.columns.forEach((c) => (c.width = 14));
    zip.append(Buffer.from(await wb.xlsx.writeBuffer()), { name: `${plan.root}/其它文件/发音人信息.xlsx` });
  }

  // 一个一个来：等上一条写进 zip 再打开下一个文件。一个县几万条录音，一次全打开会耗尽文件句柄
  for (const item of plan.items) {
    const f = await store.get(item.storageKey);
    if (!f) throw new Error(`录音文件丢失：${item.storageKey}`);
    const written = new Promise<void>((resolve, reject) => {
      zip.once('entry', () => resolve());
      f.stream.once('error', reject);
    });
    zip.append(f.stream, { name: item.path, store: true });
    await written;
  }

  await zip.finalize();
  await done;
  await rename(tmp, outFile);
  onProgress(1);
  return { bytes: (await stat(outFile)).size };
}
