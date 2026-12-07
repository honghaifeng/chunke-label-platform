/**
 * 路由参数校验。:id 这类参数直接拼进 SQL 当 integer 用，非数字（或超出 int4 范围）会让数据库报错变成 500，
 * 这里提前拦下来回 400。
 */
import type { Router } from 'express';

const INT4_MAX = 2147483647;

/** 是否为 int4 范围内的非负整数（接受数字或纯数字字符串） */
export function isIntId(v: unknown): boolean {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
  return /^[0-9]{1,10}$/.test(s) && Number(s) <= INT4_MAX;
}

/** 给路由器上的这些参数挂校验：不是整数就回 400 */
export function intParams(r: Router, ...names: string[]) {
  for (const name of names) {
    r.param(name, (_req, res, next, value) => {
      if (isIntId(value)) return next();
      res.status(400).json({ error: `参数 ${name} 不正确` });
    });
  }
}
