/**
 * 组织与邀请（管理员）：建组织 → 生成邀请链接 → 兼职点链接注册，自动进入该组织。
 */
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { intParams } from '../params';

/** 邀请码：8 位，去掉易混字符 */
export function newInviteCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join('');
}

export function orgsRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('admin'));
  intParams(r, 'id');

  r.get('/', async (_req, res) => {
    const rows = await ctx.db.query(
      `select o.id, o.name, o.invite_code as "inviteCode", o.active, o.created_at as "createdAt",
              (select count(*) from sy_users u where u.org_id = o.id) as members,
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c join sy_users u on u.id = c.recorder_id
                where u.org_id = o.id and c.status in ('pending_review', 'approved')) as "durationSec"
         from sy_organizations o order by o.id`,
    );
    res.json(rows.rows);
  });

  r.post('/', async (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name || name.length > 50) return res.status(400).json({ error: '请填写组织名称（50 字以内）' });
    try {
      const row = (await ctx.db.query<{ id: number }>(
        'insert into sy_organizations(name, invite_code, created_by) values ($1, $2, $3) returning id', [name, newInviteCode(), req.user!.id],
      )).rows[0];
      await audit(ctx.db, req.user!.id, 'org_create', name);
      res.json(row);
    } catch (err) {
      if (/unique/i.test(String((err as Error).message))) return res.status(409).json({ error: '组织名称已存在' });
      throw err;
    }
  });

  r.patch('/:id', async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body ?? {};
    if (typeof b.name === 'string' && b.name.trim()) await ctx.db.query('update sy_organizations set name = $2 where id = $1', [id, b.name.trim().slice(0, 50)]);
    if (typeof b.active === 'boolean') await ctx.db.query('update sy_organizations set active = $2 where id = $1', [id, b.active]);
    await audit(ctx.db, req.user!.id, 'org_update', String(id), b);
    res.json({ ok: true });
  });

  /** 重置邀请码：旧链接立即失效（已注册的人不受影响） */
  r.post('/:id/invite/reset', async (req, res) => {
    const id = Number(req.params.id);
    const code = newInviteCode();
    const u = await ctx.db.query('update sy_organizations set invite_code = $2 where id = $1', [id, code]);
    if (!u.rowCount) return res.status(404).json({ error: '组织不存在' });
    await audit(ctx.db, req.user!.id, 'org_invite_reset', String(id));
    res.json({ inviteCode: code });
  });

  return r;
}
