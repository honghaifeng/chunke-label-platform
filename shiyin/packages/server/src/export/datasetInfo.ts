/**
 * 交付格式的目录、文件名规则和三级 dataset_info 汇总（《交付格式》一、交付目录结构）。
 * 交付导出（plan.ts）和按批次导出（batchAudio.ts）共用。
 *
 *   source_{供应商}/{试录|正式}/ds_{YYYYMMDD}/{方言}/{省}/{市}/{区县}/audio/{省}_{市}_{区县}_{spk001}_sample001.wav
 *                                                              /{省}_{市}_{区县}_metadata.jsonl
 *                                                              /{省}_{市}_{区县}_dataset_info.jsonl
 *                                              /{省}/{市}/{省}_{市}_dataset_info.jsonl
 *                                              /{省}/{省}_dataset_info.jsonl
 *   直辖市没有“市”这一级（city_py 为空）：wuyu/shanghai/qingpuqu/shanghai_qingpuqu_metadata.jsonl
 *
 * dataset_info 每个文件只有一行：{"area","language","sample_rate","bit","length","audio_number"}，
 * length = 下属所有音频的有效时长之和（metadata 里的 duration 之和）。
 */
import { DEFAULT_QC_CONFIG } from '@shiyin/shared';

/** 区县的拼音信息（regions 表的几个字段） */
export interface RegionPy {
  dialect_py: string;
  province_py: string;
  city_py: string;
  county_py: string;
}

export interface TextFile {
  path: string;
  content: string;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** 交付根目录：source_{供应商}/{阶段}/ds_{日期} */
export const deliveryRoot = (supplier: string, phase: string, dsDate: string) => `source_${supplier}/${phase}/ds_${dsDate}`;

/** 是否直辖市（没有市这一级） */
export const isMunicipalityPy = (r: RegionPy) => !r.city_py;

/** 文件名前缀：{省}_{市}_{区县}，直辖市 {省}_{区县} */
export const countyBase = (r: RegionPy) => (isMunicipalityPy(r) ? `${r.province_py}_${r.county_py}` : `${r.province_py}_${r.city_py}_${r.county_py}`);

/** 区县目录（相对交付根目录）：{方言}/{省}/{市}/{区县}，直辖市少市这一级 */
export const countyRelDir = (r: RegionPy) => [r.dialect_py, r.province_py, r.city_py, r.county_py].filter(Boolean).join('/');

/** metadata 文件名；suffix 如 _train（测试阶段要求），正式默认空 */
export const metadataName = (r: RegionPy, suffix = '') => `${countyBase(r)}_metadata${suffix}.jsonl`;

/** dataset_info 的一行（不含换行） */
export function datasetInfoLine(area: string, language: string, length: number, audioNumber: number): string {
  return JSON.stringify({ area, language, sample_rate: DEFAULT_QC_CONFIG.targetSampleRate, bit: 16, length: r3(length), audio_number: audioNumber });
}

/** 区县级 dataset_info 文件 */
export function countyInfoText(root: string, r: RegionPy, length: number, audioNumber: number): TextFile {
  const base = countyBase(r);
  return { path: `${root}/${countyRelDir(r)}/${base}_dataset_info.jsonl`, content: datasetInfoLine(base, r.dialect_py, length, audioNumber) + '\n' };
}

/** 市级、省级 dataset_info：按下属区县汇总（先市后省，直辖市只有省级） */
export function upperInfoTexts(root: string, counties: Array<{ region: RegionPy; length: number; audioNumber: number }>): TextFile[] {
  type Agg = { path: string; area: string; lang: string; len: number; n: number };
  const cityAgg = new Map<string, Agg>();
  const provAgg = new Map<string, Agg>();
  const add = (m: Map<string, Agg>, key: string, path: string, area: string, lang: string, len: number, n: number) => {
    const cur = m.get(key) ?? { path, area, lang, len: 0, n: 0 };
    cur.len += len;
    cur.n += n;
    m.set(key, cur);
  };
  for (const { region: r, length, audioNumber } of counties) {
    if (!isMunicipalityPy(r)) {
      add(cityAgg, `${r.dialect_py}/${r.province_py}/${r.city_py}`, `${root}/${r.dialect_py}/${r.province_py}/${r.city_py}/${r.province_py}_${r.city_py}_dataset_info.jsonl`,
        `${r.province_py}_${r.city_py}`, r.dialect_py, length, audioNumber);
    }
    add(provAgg, `${r.dialect_py}/${r.province_py}`, `${root}/${r.dialect_py}/${r.province_py}/${r.province_py}_dataset_info.jsonl`, r.province_py, r.dialect_py, length, audioNumber);
  }
  return [...cityAgg.values(), ...provAgg.values()].map((a) => ({ path: a.path, content: datasetInfoLine(a.area, a.lang, a.len, a.n) + '\n' }));
}

/** 三级 dataset_info 全部文件：区县级在前，然后市级、省级 */
export function datasetInfoTexts(root: string, counties: Array<{ region: RegionPy; length: number; audioNumber: number }>): TextFile[] {
  return [...counties.map((c) => countyInfoText(root, c.region, c.length, c.audioNumber)), ...upperInfoTexts(root, counties)];
}
