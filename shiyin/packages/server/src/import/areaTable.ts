/**
 * 区县片区配置表（甲方给的，如：项目 | 省 | 市 | 区县 | 方言 | 片区）。
 * 可以带表头，也可以不带：不带表头时，找到“省”所在列（值以 省/市/自治区 结尾），往后依次是 市、区县、方言、片区。
 */
import { guessColumn, parseCsv, type Table } from './table';

export interface AreaRow {
  line: number;
  province: string;
  city: string;
  county: string;
  dialect: string;
  area: string;
}

/** 省级行政区简称：不带表头、省份又写成“湖北”这种简称时，靠它找“省”在哪一列 */
const PROVINCES = ['北京', '天津', '河北', '山西', '内蒙古', '辽宁', '吉林', '黑龙江', '上海', '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南',
  '广东', '广西', '海南', '重庆', '四川', '贵州', '云南', '西藏', '陕西', '甘肃', '青海', '宁夏', '新疆', '香港', '澳门', '台湾'];
const isProvince = (c: string) => /(省|自治区|市|特别行政区)$/.test(c) || PROVINCES.includes(c);

const HEADER_WORDS = ['项目', '省', '省份', '省级', '市', '地级', '地级市', '城市', '区县', '区/县', '区/县级', '县区', '方言', '主要方言', '片区', '主要片区', '方言片区'];

/** 粘贴的文本：Excel 复制出来是制表符分隔；也兼容逗号分隔 */
export function textToRows(text: string): string[][] {
  const t = text.replace(/^﻿/, '');
  if (t.includes('\t')) return t.split(/\r?\n/).map((l) => l.split('\t').map((c) => c.trim()));
  const tbl = parseCsvLoose(t);
  return tbl;
}

function parseCsvLoose(t: string): string[][] {
  try {
    const tb = parseCsv(t);
    return [tb.headers, ...tb.rows];
  } catch {
    // 只有一行时 parseCsv 会报“至少要有表头和一行数据”
    return t.split(/\r?\n/).map((l) => l.split(',').map((c) => c.trim()));
  }
}

export const tableToRows = (t: Table): string[][] => [t.headers.map((h) => (/^第\d+列$/.test(h) ? '' : h)), ...t.rows];

export function rowsToAreas(all: string[][]): { rows: AreaRow[]; errors: string[] } {
  const lines = all.map((r, i) => ({ cells: r.map((c) => (c ?? '').trim()), line: i + 1 })).filter((r) => r.cells.some(Boolean));
  if (!lines.length) return { rows: [], errors: ['没有数据'] };
  const errors: string[] = [];
  const first = lines[0].cells;
  const isHeader = first.filter((c) => HEADER_WORDS.includes(c.replace(/\s/g, ''))).length >= 2;
  let col: Record<'province' | 'city' | 'county' | 'dialect' | 'area', number>;
  let data = lines;
  if (isHeader) {
    data = lines.slice(1);
    col = {
      province: guessColumn(first, ['省', '省份', '省级']),
      city: guessColumn(first, ['地级市', '地级', '城市', '市']),
      county: guessColumn(first, ['区县', '区/县', '区/县级', '县区', '县']),
      dialect: guessColumn(first, ['主要方言', '方言']),
      area: guessColumn(first, ['主要片区', '方言片区', '片区']),
    };
    // “省”这个词会被“省级”之类先命中，市列可能误认成省列：省、市不能是同一列
    if (col.city === col.province) col.city = -1;
  } else {
    const p = (data[0]?.cells ?? []).findIndex(isProvince);
    if (p < 0) return { rows: [], errors: ['认不出“省”在哪一列。请带上表头（省、市、区县、方言、片区），或按“项目、省、市、区县、方言、片区”的顺序粘贴'] };
    col = { province: p, city: p + 1, county: p + 2, dialect: p + 3, area: p + 4 };
  }
  if (col.province < 0 || col.county < 0 || col.area < 0) return { rows: [], errors: ['表头里要有“省”“区县”“片区”这几列'] };
  const get = (cells: string[], i: number) => (i >= 0 ? cells[i] ?? '' : '');
  const rows: AreaRow[] = [];
  for (const { cells, line } of data) {
    const r = { line, province: get(cells, col.province), city: get(cells, col.city), county: get(cells, col.county), dialect: get(cells, col.dialect), area: get(cells, col.area) };
    if (!r.province || !r.county) {
      errors.push(`第 ${line} 行：省、区县不能为空`);
      continue;
    }
    if (r.area.length > 30) {
      errors.push(`第 ${line} 行：片区名太长`);
      continue;
    }
    rows.push(r);
  }
  return { rows, errors };
}
