/**
 * 正字表的区县规范化与审核提示。
 *
 * 甲方正字表“区县”一列形如“湖北省-恩施土家族苗族自治州-巴东县；云南-昆明市-呈贡区”，写法不完全规整，
 * 入库时规范化成 {province, city, county}；按区县查找时用省 + 区县名匹配（市名写法不统一，不参与匹配）。
 */
import { sameName } from '@shiyin/shared';
import type { Queryable } from './db';

export interface OrthoCounty {
  province: string;
  city: string;
  county: string;
}

export interface OrthoEntry {
  id: number;
  dialect: string;
  conceptNo: number | null;
  phonetic: string;
  word: string;
  mandarin: string;
  note: string;
  counties: OrthoCounty[];
}

/** 一句话的正字提示：普通话文本里出现了词项的普通话词，本区县应写作 word */
export interface OrthoHint {
  entryId: number;
  mandarin: string;
  word: string;
  phonetic: string;
  note: string;
  /** 正确方言文本（transcript）里是否已用这个正字 */
  used: boolean;
}

/** 省级行政区规范全称 */
const PROVINCES = ['北京市', '天津市', '河北省', '山西省', '内蒙古自治区', '辽宁省', '吉林省', '黑龙江省', '上海市', '江苏省', '浙江省', '安徽省',
  '福建省', '江西省', '山东省', '河南省', '湖北省', '湖南省', '广东省', '广西壮族自治区', '海南省', '重庆市', '四川省', '贵州省', '云南省',
  '西藏自治区', '陕西省', '甘肃省', '青海省', '宁夏回族自治区', '新疆维吾尔自治区', '香港特别行政区', '澳门特别行政区', '台湾省'];
const MUNICIPALITIES = new Set(['北京市', '天津市', '上海市', '重庆市']);
const PROVINCE_SUFFIX = /(省|市|特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区)$/u;
const provinceKey = (s: string) => s.replace(/\s/g, '').replace(PROVINCE_SUFFIX, '');
const PROVINCE_BY_KEY = new Map(PROVINCES.map((p) => [provinceKey(p), p]));

/** 省名规范成全称（“云南”→“云南省”、“广西”→“广西壮族自治区”）；认不出返回 null */
export function canonProvince(raw: string): string | null {
  const k = provinceKey(raw.trim());
  return k ? PROVINCE_BY_KEY.get(k) ?? null : null;
}

/** “直辖”“（省直辖县级市_县_地区）”“省直辖”这类不是真正的市名 */
const PSEUDO_CITY = /^[（(].*[)）]$|直辖/u;

/** 把“省-市-区县”拆开并规范化；认不出的返回 null */
export function parseCounty(raw: string): OrthoCounty | null {
  const parts = String(raw ?? '')
    .replace(/[－—–―‐]/g, '-')
    .split('-')
    .map((s) => s.replace(/\s/g, ''));
  if (parts.length !== 2 && parts.length !== 3) return null;
  const province = canonProvince(parts[0]);
  const county = parts[parts.length - 1];
  if (!province || !county || /[（）()_]/.test(county)) return null;
  let city = parts.length === 3 ? parts[1] : '';
  // 直辖市不写市（与 regions 表一致）；“直辖”“（省直辖…）”一律当作空
  if (PSEUDO_CITY.test(city) || MUNICIPALITIES.has(province)) city = '';
  return { province, city, county };
}

/** 甲方写法的区县串（“；”分隔，也兼容半角分号、换行）拆成规范区县；认不出的原样放进 bad */
export function parseCounties(raw: string): { counties: OrthoCounty[]; bad: string[] } {
  const counties: OrthoCounty[] = [];
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const piece of String(raw ?? '').split(/[;；\n\r]+/)) {
    const t = piece.trim();
    if (!t) continue;
    const c = parseCounty(t);
    if (!c) {
      if (!bad.includes(t)) bad.push(t);
      continue;
    }
    const k = countyKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    counties.push(c);
  }
  return { counties, bad };
}

/** 区县去重用的键：规范省名 + 区县名 */
export const countyKey = (c: OrthoCounty) => `${c.province}|${c.county}`;

/** 规范区县写回甲方写法：直辖市写“重庆市-重庆市-万州区”，其他没有市的写“省-直辖-区县” */
export function formatCounty(c: OrthoCounty): string {
  const city = c.city || (MUNICIPALITIES.has(c.province) ? c.province : '直辖');
  return `${c.province}-${city}-${c.county}`;
}

export const formatCounties = (list: OrthoCounty[]) => list.map(formatCounty).join('；');

/** 区县是否同一个：省按规范全称比，区县名按 sameName 宽松比（“竹溪县”=“竹溪”），市不参与 */
export function countyMatches(c: OrthoCounty, province: string, county: string): boolean {
  const p = canonProvince(province);
  if (p ? c.province !== p : !sameName(c.province, province)) return false;
  return sameName(c.county, county);
}

interface OrthoRow {
  id: number;
  dialect: string;
  concept_no: number | null;
  phonetic: string;
  word: string;
  mandarin: string;
  note: string;
  counties: OrthoCounty[] | string;
}

export const ORTHO_COLUMNS = 'id, dialect, concept_no, phonetic, word, mandarin, note, counties';

export function toEntry(r: OrthoRow): OrthoEntry {
  return {
    id: r.id, dialect: r.dialect, conceptNo: r.concept_no, phonetic: r.phonetic, word: r.word, mandarin: r.mandarin, note: r.note,
    counties: typeof r.counties === 'string' ? JSON.parse(r.counties) : r.counties ?? [],
  };
}

/** 某区县适用的正字条目（按区县的省、区县名匹配；区县配了方言且该方言有条目时只取该方言，否则不限方言） */
export async function entriesForRegion(db: Queryable, regionId: number): Promise<OrthoEntry[]> {
  const g = (await db.query<{ province: string; county: string; dialect: string }>('select province, county, dialect from sy_regions where id = $1', [regionId])).rows[0];
  if (!g) return [];
  const dialect = (g.dialect ?? '').trim();
  let useDialect = false;
  if (dialect) {
    useDialect = (await db.query('select 1 from sy_orthography where dialect = $1 limit 1', [dialect])).rows.length > 0;
  }
  const rows = (await db.query<OrthoRow>(
    `select ${ORTHO_COLUMNS} from sy_orthography where ($1 is null or dialect = $1) order by concept_no nulls last, id`,
    [useDialect ? dialect : null],
  )).rows;
  return rows.map(toEntry).filter((e) => e.counties.some((c) => countyMatches(c, g.province, g.county)));
}

/**
 * 逐句算正字提示：普通话词在 mandarin 文本里出现的条目。
 * 长词优先：“他们”命中的位置不再算“他”；同一个普通话词有多个方言词时全部返回（按方言词去重）。
 * 结果按普通话词在句子里第一次出现的位置排序。
 */
export function hintsFor(mandarin: string, transcript: string, entries: OrthoEntry[]): OrthoHint[] {
  const text = mandarin ?? '';
  const said = transcript ?? '';
  if (!text) return [];
  const byWord = new Map<string, OrthoEntry[]>();
  for (const e of entries) {
    const m = e.mandarin.trim();
    if (!m || !e.word.trim()) continue;
    const list = byWord.get(m);
    if (list) list.push(e);
    else byWord.set(m, [e]);
  }
  const words = [...byWord.keys()].sort((a, b) => b.length - a.length);
  const covered = new Array<boolean>(text.length).fill(false);
  const hits: Array<{ word: string; pos: number }> = [];
  for (const w of words) {
    let first = -1;
    for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) {
      let free = true;
      for (let j = i; j < i + w.length; j++) if (covered[j]) { free = false; break; }
      if (!free) continue;
      for (let j = i; j < i + w.length; j++) covered[j] = true;
      if (first < 0) first = i;
    }
    if (first >= 0) hits.push({ word: w, pos: first });
  }
  hits.sort((a, b) => a.pos - b.pos || b.word.length - a.word.length);
  const out: OrthoHint[] = [];
  for (const h of hits) {
    const seen = new Set<string>();
    for (const e of byWord.get(h.word)!) {
      const word = e.word.trim();
      if (seen.has(word)) continue;
      seen.add(word);
      out.push({ entryId: e.id, mandarin: h.word, word, phonetic: e.phonetic, note: e.note, used: said.includes(word) });
    }
  }
  return out;
}
