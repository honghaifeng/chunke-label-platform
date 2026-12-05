/**
 * 两步导入的暂存：预览时把解析结果放内存，确认时凭令牌取回。10 分钟过期。
 */
import { randomBytes } from 'node:crypto';
import type { Table } from './table';

interface Staged {
  kind: string;
  userId: number;
  table: Table;
  filename: string;
  expires: number;
}

const TTL_MS = 10 * 60_000;
const staged = new Map<string, Staged>();

export function stage(kind: string, userId: number, table: Table, filename: string): string {
  const now = Date.now();
  for (const [k, v] of staged) if (v.expires < now) staged.delete(k);
  const token = randomBytes(16).toString('hex');
  staged.set(token, { kind, userId, table, filename, expires: now + TTL_MS });
  return token;
}

export function takeStaged(token: string, kind: string, userId: number): Staged | null {
  const s = staged.get(token);
  if (!s || s.kind !== kind || s.userId !== userId || s.expires < Date.now()) return null;
  return s;
}

export function dropStaged(token: string) {
  staged.delete(token);
}

/** 任意解析结果的暂存（需求包导入用），规则同上：10 分钟过期、只能本人取 */
const stagedAny = new Map<string, { kind: string; userId: number; data: unknown; filename: string; expires: number }>();

export function stageData(kind: string, userId: number, data: unknown, filename: string): string {
  const now = Date.now();
  for (const [k, v] of stagedAny) if (v.expires < now) stagedAny.delete(k);
  const token = randomBytes(16).toString('hex');
  stagedAny.set(token, { kind, userId, data, filename, expires: now + TTL_MS });
  return token;
}

export function takeData<T>(token: string, kind: string, userId: number): { data: T; filename: string } | null {
  const s = stagedAny.get(token);
  if (!s || s.kind !== kind || s.userId !== userId || s.expires < Date.now()) return null;
  return { data: s.data as T, filename: s.filename };
}

export function dropData(token: string) {
  stagedAny.delete(token);
}
