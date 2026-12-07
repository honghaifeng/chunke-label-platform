/**
 * 区县名称宽松匹配：“竹溪县”=“竹溪”、“湖北省”=“湖北”。市可以不填；填了也按宽松规则比。
 * 用在片区配置、导入需求批次时找已有的区县（片区配置可能先于需求包录入）。
 */
import { sameName } from '@shiyin/shared';
import type { Queryable } from './db';

export interface RegionKey {
  province: string;
  city: string;
  county: string;
}
export interface RegionRow extends RegionKey {
  id: number;
  area: string;
  dialect: string;
}

export function matchRegions<T extends RegionKey>(all: T[], k: RegionKey): T[] {
  const exact = all.filter((g) => g.province === k.province && g.city === k.city && g.county === k.county);
  if (exact.length) return exact;
  return all.filter((g) => sameName(g.province, k.province) && sameName(g.county, k.county) && (!k.city || !g.city || sameName(g.city, k.city)));
}

export async function loadRegions(q: Queryable): Promise<RegionRow[]> {
  return (await q.query<RegionRow>('select id, province, city, county, area, dialect from sy_regions')).rows;
}
