import { setPassword } from '../accounts';
import { Router } from 'express';
import type { AppCtx } from '../app';
import { hashPassword, passwordProblem, verifyPassword } from '../auth/password';
import {
  clearSessionCookie, createSession, destroySession, destroyUserSessions, readToken, setSessionCookie, type Role,
} from '../auth/session';
import { audit } from '../audit';

/** 登录失败限流：同一 IP+用户名 15 分钟内最多失败 10 次 */
const failures = new Map<string, { n: number; until: number }>();
const WINDOW_MS = 15 * 60_000;
const MAX_FAILS = 10;

export function authRouter(ctx: AppCtx) {
  const r = Router();

  r.post('/login', async (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');
    const key = `${req.ip}|${username}`;
    const f = failures.get(key);
    if (f && f.until > Date.now() && f.n >= MAX_FAILS) return res.status(429).json({ error: '尝试次数过多，请 15 分钟后再试' });

    const u = (await ctx.db.query<{ id: number; password_hash: string; display_name: string; role: Role; must_change_password: boolean; active: boolean; can_review: boolean }>(
      `select id, password_hash, display_name, role, must_change_password, active and platform_status in ('active', 'shiyin') as active, can_review from sy_users where username = $1`, [username],
    )).rows[0];
    const ok = !!u && u.active && (await verifyPassword(password, u.password_hash));
    if (!ok) {
      const cur = f && f.until > Date.now() ? f : { n: 0, until: Date.now() + WINDOW_MS };
      cur.n++;
      failures.set(key, cur);
      return res.status(401).json({ error: '用户名或密码不正确' });
    }
    failures.delete(key);
    const token = await createSession(ctx.db, u.id, req.header('user-agent') ?? '');
    setSessionCookie(res, token, ctx.config.cookieSecure);
    await audit(ctx.db, u.id, 'login', username);
    res.json({ user: { id: u.id, username, displayName: u.display_name, role: u.role, mustChangePassword: u.must_change_password,
      canReview: u.role !== 'recorder' || !!u.can_review } });
  });

  r.post('/logout', async (req, res) => {
    const token = readToken(req);
    if (token) await destroySession(ctx.db, token);
    clearSessionCookie(res, ctx.config.cookieSecure);
    res.json({ ok: true });
  });

  r.get('/me', (req, res) => {
    if (!req.user) return res.status(401).json({ error: '未登录' });
    res.json({ user: req.user });
  });

  /** 改密码：首次登录也走这里（此时 requireUser 会拦截其它接口） */
  r.post('/change-password', async (req, res) => {
    if (!req.user) return res.status(401).json({ error: '未登录' });
    const oldPw = String(req.body?.oldPassword ?? '');
    const newPw = String(req.body?.newPassword ?? '');
    const problem = passwordProblem(newPw);
    if (problem) return res.status(400).json({ error: problem });
    if (oldPw === newPw) return res.status(400).json({ error: '新密码不能与旧密码相同' });
    const row = (await ctx.db.query<{ password_hash: string }>('select password_hash from sy_users where id = $1', [req.user.id])).rows[0];
    if (!row || !(await verifyPassword(oldPw, row.password_hash))) return res.status(400).json({ error: '旧密码不正确' });
    await setPassword(ctx.db, req.user.id, await hashPassword(newPw), false);
    // 其它设备上的会话全部失效，当前设备重新发一个
    await destroyUserSessions(ctx.db, req.user.id);
    const token = await createSession(ctx.db, req.user.id, req.header('user-agent') ?? '');
    setSessionCookie(res, token, ctx.config.cookieSecure);
    await audit(ctx.db, req.user.id, 'change_password', req.user.username);
    res.json({ ok: true });
  });

  return r;
}
