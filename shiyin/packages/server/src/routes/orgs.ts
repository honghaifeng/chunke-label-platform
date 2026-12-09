/**
 * 组织与邀请（管理员）：建组织 → 生成邀请链接 → 兼职点链接注册，自动进入该组织。
 * 组织可以改名、记负责人和备注、停止报名、删除（成员先移到别的组织或变成未分组，录音和时长不受影响）。
 */
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { intParams } from '../params';
import { orgLabel, workerChange } from '../workerChanges';

/** 邀请码：8 位，去掉易混字符 */
export function newInviteCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join('');
}

const PHONE_RE = /^[0-9+\- ]{5,20}$/;
const isUnique = (err: unknown) => /unique/i.test(String((err as Error).message));

/** 负责人、备注：空字符串 = 清空；不传 = 不改 */
function orgExtras(b: Record<string, unknown>): { error?: string; set: Array<[string, string | null]> } {
  const set: Array<[string, string | null]> = [];
  const text = (v: unknown, max: number) => (String(v ?? '').trim().slice(0, max) || null);
  if (b.leaderName !== undefined) set.push(['leader_name', text(b.leaderName, 20)]);
  if (b.leaderPhone !== undefined) {
    const p = text(b.leaderPhone, 20);
    if (p && !PHONE_RE.test(p)) return { error: '负责人电话格式不对', set };
    set.push(['leader_phone', p]);
  }
  if (b.note !== undefined) set.push(['note', text(b.note, 200)]);
  return { set };
}

export function orgsRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireUser('admin'));
  intParams(r, 'id');

  r.get('/', async (_req, res) => {
    // 北京时间今天 0 点
    const todayStart = new Date(Date.parse(`${new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)}T00:00:00+08:00`));
    const rows = await ctx.db.query(
      `select o.id, o.name, o.invite_code as "inviteCode", o.active, o.created_at as "createdAt",
              o.leader_name as "leaderName", o.leader_phone as "leaderPhone", o.note,
              (select count(*) from sy_users u where u.org_id = o.id) as members,
              (select count(*) from sy_users u where u.org_id = o.id and not u.active) as disabled,
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id join sy_users u on u.id = c.recorder_id
                where u.org_id = o.id and c.status = 'approved' and p.status = 'approved') as "settledSec",
              (select coalesce(sum(c.duration_sec), 0) from sy_recordings c join sy_packages p on p.id = c.package_id join sy_users u on u.id = c.recorder_id
                where u.org_id = o.id and c.status = 'pending_review' and p.status = 'submitted') as "reviewSec",
              (select count(distinct c.recorder_id) from sy_recordings c join sy_users u on u.id = c.recorder_id
                where u.org_id = o.id and c.created_at > $2) as "active7d",
              (select count(*) from sy_users u where u.org_id = o.id and u.role = 'recorder' and u.created_at >= $1) as "joinedToday",
              (select count(*) from sy_users u where u.org_id = o.id and u.role = 'recorder' and u.created_at > $2) as "joined7d",
              (select max(u.created_at) from sy_users u where u.org_id = o.id and u.role = 'recorder') as "lastJoinAt"
         from sy_organizations o order by o.id`,
      [todayStart, new Date(Date.now() - 7 * 86400_000)],
    );
    res.json(rows.rows);
  });

  r.post('/', async (req, res) => {
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim();
    if (!name || name.length > 50) return res.status(400).json({ error: '请填写组织名称（50 字以内）' });
    const ex = orgExtras(b);
    if (ex.error) return res.status(400).json({ error: ex.error });
    try {
      const row = (await ctx.db.query<{ id: number }>(
        'insert into sy_organizations(name, invite_code, created_by) values ($1, $2, $3) returning id', [name, newInviteCode(), req.user!.id],
      )).rows[0];
      for (const [col, v] of ex.set) await ctx.db.query(`update sy_organizations set ${col} = $2 where id = $1`, [row.id, v]);
      await audit(ctx.db, req.user!.id, 'org_create', name);
      res.json(row);
    } catch (err) {
      if (isUnique(err)) return res.status(409).json({ error: '组织名称已存在' });
      throw err;
    }
  });

  r.patch('/:id', async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body ?? {};
    const old = (await ctx.db.query<{ name: string }>('select name from sy_organizations where id = $1', [id])).rows[0];
    if (!old) return res.status(404).json({ error: '组织不存在' });
    const ex = orgExtras(b);
    if (ex.error) return res.status(400).json({ error: ex.error });
    let name: string | null = null;
    if (b.name !== undefined) {
      name = String(b.name ?? '').trim();
      if (!name || name.length > 50) return res.status(400).json({ error: '请填写组织名称（50 字以内）' });
    }
    try {
      await ctx.db.tx(async (q) => {
        if (name && name !== old.name) await q.query('update sy_organizations set name = $2 where id = $1', [id, name]);
        if (typeof b.active === 'boolean') await q.query('update sy_organizations set active = $2 where id = $1', [id, b.active]);
        for (const [col, v] of ex.set) await q.query(`update sy_organizations set ${col} = $2 where id = $1`, [id, v]);
      });
    } catch (err) {
      if (isUnique(err)) return res.status(409).json({ error: '组织名称已存在' });
      throw err;
    }
    await audit(ctx.db, req.user!.id, 'org_update', String(id), name && name !== old.name ? { ...b, from: old.name } : b);
    res.json({ ok: true });
  });

  /**
   * 删除组织。有成员时必须说清楚成员去哪：moveTo = 另一个组织的 id，或 null（变成未分组）。
   * 成员的录音、时长、结算都不变；每个成员的变动记录里记下原来的组织名。邀请链接随组织一起失效。
   */
  r.post('/:id/delete', async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body ?? {};
    const org = (await ctx.db.query<{ name: string }>('select name from sy_organizations where id = $1', [id])).rows[0];
    if (!org) return res.status(404).json({ error: '组织不存在' });
    const members = (await ctx.db.query<{ id: number }>('select id from sy_users where org_id = $1 order by id', [id])).rows.map((x) => Number(x.id));
    let moveTo: number | null = null;
    let moveName: string | null = null;
    if (members.length) {
      if (b.moveTo === undefined) return res.status(400).json({ error: `“${org.name}”还有 ${members.length} 名成员，请先选择他们调到哪个组织（或变成未分组）` });
      if (b.moveTo !== null) {
        moveTo = Number(b.moveTo);
        if (!Number.isInteger(moveTo) || moveTo === id) return res.status(400).json({ error: '请选择另一个组织' });
        moveName = (await ctx.db.query<{ name: string }>('select name from sy_organizations where id = $1', [moveTo])).rows[0]?.name ?? null;
        if (!moveName) return res.status(400).json({ error: '要调去的组织不存在' });
      }
    }
    await ctx.db.tx(async (q) => {
      if (members.length) {
        await q.query('update sy_user_profiles set org_id = $2 where org_id = $1', [id, moveTo]);
        for (const uid of members) {
          await workerChange(q, uid, 'org', `组织${orgLabel(org.name)}被删除，调到${orgLabel(moveName)}`, req.user!.id);
        }
      }
      await q.query('delete from sy_organizations where id = $1', [id]);
    });
    await audit(ctx.db, req.user!.id, 'org_delete', String(id), { name: org.name, members: members.length, moveTo, moveName });
    res.json({ ok: true, moved: members.length });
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
