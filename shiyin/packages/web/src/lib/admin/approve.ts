/**
 * 审核通过：方言文本正确率（审核后文本 vs 甲方原文，逐字比对）低于 95% 的包，服务端先拦下（409 code=accuracy），
 * 页面弹确认框列出这些包的字数、错字数、正确率；审核员确认后带 force 再提交。
 */
import { ApiError, post } from '../api';

export interface LowPackage { id: number; textChars: number; textErrors: number; textAccuracy: number | null }

export class LowAccuracyError extends Error {
  constructor(readonly low: LowPackage[], readonly min: number) {
    super(`有 ${low.length} 个任务包方言文本正确率低于 ${Math.round(min * 100)}%`);
  }
}

/** 提交审核通过；正确率不达标时抛 LowAccuracyError（调用方弹确认后带 force 重试） */
export async function approvePackages(url: string, ids: number[], force = false): Promise<void> {
  try {
    await post(url, { ids, ...(force ? { force: true } : {}) });
  } catch (err) {
    if (err instanceof ApiError && err.code === 'accuracy') {
      const b = err.body as { low?: LowPackage[]; min?: number } | undefined;
      throw new LowAccuracyError(b?.low ?? [], b?.min ?? 0.95);
    }
    throw err;
  }
}

export const pct = (x: number | null | undefined, digits = 1) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(digits)}%`);

/** 确认框正文：逐个列出不达标的包（最多 8 个） */
export function lowAccuracyMessage(e: LowAccuracyError, label: (id: number) => string = (id) => `#${id}`): string {
  const lines = e.low.slice(0, 8).map((p) => `${label(p.id)}：${p.textChars} 字，错 ${p.textErrors} 字，正确率 ${pct(p.textAccuracy)}`);
  if (e.low.length > 8) lines.push(`……共 ${e.low.length} 个`);
  return `审核改字后，下面的任务包方言文本正确率低于 ${Math.round(e.min * 100)}%（甲方原文与审核后文本逐字比对，标点不计）：\n${lines.join('\n')}\n\n达不到要求的可以取消后打回重录；确认无误也可以继续通过。`;
}
