/**
 * 账号管理（仅管理员）。录音员绑定负责的区县，只能给这些区县建档和录音。
 */
import { createPlatformUser, setPassword } from '../accounts';
import { Router } from 'express';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { generatePassword, hashPassword } from '../auth/password';
import { destroyUserSessions, requireUser, type Role } from '../auth/session';
import type { Queryable } from '../db';
import { intParams } from '../params';

const ROLES: Role[] = ['admin', 'recorder', 'qc'];
const USERNAME_RE = /^[a-zA-Z0-9_.-]{2,32}$/;

export interface UserRow {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  active: boolean;
  mustChangePassword: boolean;
  createdAt: string;
  regionIds: number[];
  /** 兼职开了审核权限（= 审核员），后台账号里也列出来 */
  canReview: boolean;
}

export async function listUsers(db: Queryable): Promise<UserRow[]> {
  const r = await db.query<{ id: number; username: string; display_name: string; role: Role; active: boolean; must_change_password: boolean; created_at: Date; region_ids: number[] | null; can_review: boolean }>(
    `select u.id, u.username, u.display_name, u.role, u.active, u.must_change_password, u.created_at, u.can_review,
            json_group_array(rr.region_id order by rr.region_id) filter (where rr.region_id is not null) as region_ids
       from sy_users u left join sy_recorder_regions rr on rr.user_id = u.id
      group by u.id order by u.id`,
  );
  return r.rows.map((u) => ({
    id: u.id, username: u.username, displayName: u.display_name, role: u.role, active: u.active,
    mustChangePassword: u.must_change_password, createdAt: new Date(u.created_at).toISOString(), regionIds: u.region_ids ?? [],
    canReview: u.role !== 'recorder' || !!u.can_review,
  }));
}

async function setRegions(q: Queryable, userId: number, regionIds: unknown) {
  if (!Array.isArray(regionIds)) return;
  const ids = [...new Set(regionIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  await q.query('delete from sy_recorder_regions where user_id = $1', [userId]);
  for (const id of ids) await q.query('insert into sy_recorder_regions(user_id, region_id) values ($1, $2) on conflict do nothing', [userId, id]);
}

export function usersRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('admin'));
  intParams(r, 'id');

  r.get('/', async (_req, res) => res.json(await listUsers(ctx.db)));

  /** 建号：不给密码则生成临时密码，只在这次响应里返回一次 */
  r.post('/', async (req, res) => {
    const username = String(req.body?.username ?? '').trim();
    const displayName = String(req.body?.displayName ?? '').trim();
    const role = req.body?.role as Role;
    if (!USERNAME_RE.test(username)) return res.status(400).json({ error: '用户名只能用 2～32 位字母、数字、下划线、点、横线' });
    if (!displayName || displayName.length > 50) return res.status(400).json({ error: '姓名不能为空' });
    if (!ROLES.includes(role)) return res.status(400).json({ error: '角色不正确' });
    const tempPassword = generatePassword();
    try {
      const id = await ctx.db.tx(async (q) => {
        const uid = await createPlatformUser(q, { username, name: displayName, passwordHash: await hashPassword(tempPassword), recorder: role === 'recorder' });
        await q.query('insert into sy_user_profiles(id, role, must_change_password) values ($1, $2, true)', [uid, role]);
        await setRegions(q, uid, req.body?.regionIds);
        return uid;
      });
      await audit(ctx.db, req.user!.id, 'user_create', username, { role });
      res.json({ id, tempPassword });
    } catch (err) {
      if (/unique/i.test(String((err as Error).message))) return res.status(409).json({ error: '用户名已存在' });
      throw err;
    }
  });

  r.patch('/:id', async (req, res) => {
    const id = Number(req.params.id);
    const target = (await ctx.db.query<{ id: number; role: Role }>('select id, role from sy_users where id = $1', [id])).rows[0];
    if (!target) return res.status(404).json({ error: '账号不存在' });
    const b = req.body ?? {};
    if (b.role !== undefined && !ROLES.includes(b.role)) return res.status(400).json({ error: '角色不正确' });
    if (id === req.user!.id && (b.active === false || (b.role && b.role !== 'admin'))) {
      return res.status(400).json({ error: '不能停用自己或取消自己的管理员身份' });
    }
    await ctx.db.tx(async (q) => {
      if (typeof b.displayName === 'string' && b.displayName.trim()) await q.query('update users set name = $1 where id = $2', [b.displayName.trim().slice(0, 50), id]);
      if (b.role) await q.query('update sy_user_profiles set role = $1 where id = $2', [b.role, id]);
      if (typeof b.active === 'boolean') await q.query('update sy_user_profiles set active = $1 where id = $2', [b.active, id]);
      await setRegions(q, id, b.regionIds);
    });
    if (b.active === false) await destroyUserSessions(ctx.db, id);
    await audit(ctx.db, req.user!.id, 'user_update', String(id), b);
    res.json({ ok: true });
  });

  r.post('/:id/reset-password', async (req, res) => {
    const id = Number(req.params.id);
    const tempPassword = generatePassword();
    if (!(await setPassword(ctx.db, id, await hashPassword(tempPassword), true))) return res.status(404).json({ error: '账号不存在' });
    await destroyUserSessions(ctx.db, id);
    await audit(ctx.db, req.user!.id, 'user_reset_password', String(id));
    res.json({ tempPassword });
  });

  return r;
}
