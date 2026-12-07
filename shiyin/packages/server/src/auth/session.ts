/**
 * 会话：随机令牌放在 HttpOnly Cookie 里，库里只存令牌的哈希。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Db } from '../db';

export const COOKIE = 'sy_sid';
const TTL_DAYS = 14;

export type Role = 'admin' | 'recorder' | 'qc';

export interface SessionUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  mustChangePassword: boolean;
  /** 能不能审核任务包：管理员、审核员（qc）都能；兼职（recorder）要管理员在兼职名单里开了审核权限 */
  canReview: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export async function createSession(db: Db, userId: number, userAgent: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `insert into sy_sessions(token_hash, user_id, expires_at, user_agent) values ($1, $2, ts_add(now(), ${TTL_DAYS * 86400}), $3)`,
    [sha(token), userId, userAgent.slice(0, 300)],
  );
  return token;
}

export async function destroySession(db: Db, token: string) {
  await db.query('delete from sy_sessions where token_hash = $1', [sha(token)]);
}

export async function destroyUserSessions(db: Db, userId: number) {
  await db.query('delete from sy_sessions where user_id = $1', [userId]);
}

export function readToken(req: Request): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function setSessionCookie(res: Response, token: string, secure: boolean) {
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: TTL_DAYS * 86400_000 });
}

export function clearSessionCookie(res: Response, secure: boolean) {
  res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'lax', secure, path: '/' });
}

/** 解析会话，挂到 req.user；没登录不拦截 */
export function loadUser(db: Db) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const token = readToken(req);
    if (token) {
      const r = await db.query<{ id: number; username: string; display_name: string; role: Role; must_change_password: boolean; can_review: boolean }>(
        `select u.id, u.username, u.display_name, u.role, u.must_change_password, u.can_review
           from sy_sessions s join sy_users u on u.id = s.user_id
          where s.token_hash = $1 and s.expires_at > now() and u.active and u.platform_status in ('active', 'shiyin')`,
        [sha(token)],
      );
      const u = r.rows[0];
      if (u) {
        req.user = {
          id: u.id, username: u.username, displayName: u.display_name, role: u.role, mustChangePassword: u.must_change_password,
          // SQLite 存 0/1：查询层已按列名还原成布尔，这里再 !! 一次兜底
          canReview: u.role !== 'recorder' || !!u.can_review,
        };
      }
    }
    next();
  };
}

/** 要求登录；可选限定角色。首次登录未改密码时，只放行改密码和退出 */
export function requireUser(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: '请先登录' });
    if (req.user.mustChangePassword) return res.status(403).json({ error: '请先修改初始密码', code: 'must_change_password' });
    if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: '没有权限' });
    next();
  };
}

/** 要求有审核权限：管理员、审核员（qc），或开了审核权限的兼职 */
export function requireReviewer() {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: '请先登录' });
    if (req.user.mustChangePassword) return res.status(403).json({ error: '请先修改初始密码', code: 'must_change_password' });
    if (!req.user.canReview) return res.status(403).json({ error: '没有审核权限' });
    next();
  };
}

/**
 * 防跨站请求伪造：所有写操作必须带自定义请求头。别的网站的表单和图片请求带不了自定义头，
 * 配合 SameSite=Lax 的 Cookie 足够了。
 */
export function requireCsrfHeader(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.header('x-shiyin') !== '1') return res.status(403).json({ error: '请求被拒绝（缺少安全请求头）' });
  next();
}
