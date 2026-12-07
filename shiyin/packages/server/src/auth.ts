import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config';

/** M0 阶段的简单访问口令。M1 换成账号登录。 */
export function requireAccessCode(req: Request, res: Response, next: NextFunction) {
  if (!config.accessCode) return next();
  const given = String(req.header('x-access-code') ?? req.query.code ?? '');
  const a = Buffer.from(given);
  const b = Buffer.from(config.accessCode);
  if (a.length === b.length && timingSafeEqual(a, b)) return next();
  res.status(401).json({ error: '访问口令不正确' });
}
