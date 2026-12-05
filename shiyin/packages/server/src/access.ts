import type { Request, Response, NextFunction } from 'express';
import type { Queryable } from './db';

export interface RegionRow {
  id: number;
  province: string;
  city: string;
  county: string;
  dialect: string;
  active: boolean;
}

/** 管理员、质检员能看所有区县；录音员只能操作绑定给自己的区县 */
export async function regionForUser(db: Queryable, req: Request, regionId: number): Promise<RegionRow | null> {
  if (!Number.isInteger(regionId)) return null;
  const r = (await db.query<RegionRow>('select id, province, city, county, dialect, active from sy_regions where id = $1', [regionId])).rows[0];
  if (!r) return null;
  if (req.user!.role !== 'recorder') return r;
  const bound = await db.query('select 1 from sy_recorder_regions where user_id = $1 and region_id = $2', [req.user!.id, regionId]);
  return bound.rowCount ? r : null;
}

/** 路由里用：取不到（不存在或无权限）就回 404，不暴露是否存在 */
export function withRegion(db: Queryable, param = 'regionId') {
  return async (req: Request, res: Response, next: NextFunction) => {
    const r = await regionForUser(db, req, Number(req.params[param]));
    if (!r) return res.status(404).json({ error: '区县不存在或不在你的负责范围' });
    (req as Request & { region: RegionRow }).region = r;
    next();
  };
}

export const regionOf = (req: Request) => (req as Request & { region: RegionRow }).region;
