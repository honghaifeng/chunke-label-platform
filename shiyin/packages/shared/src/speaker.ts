/**
 * 发音人建档规则（甲方《需求》三、说话人要求）。手机端填问卷时实时提示，服务端入库前再校验一次。
 */

export type Gender = 'male' | 'female';
export type AgeBand = 'young' | 'middle' | 'old';

export const OCCUPATIONS = ['学生', '上班族', '商户', '司机', '服务人员', '家庭主妇/主夫', '退休人员', '农村居民', '县城居民', '其他'] as const;

/** 当前使用的知情同意书版本；内容变更时改这个号 */
export const CONSENT_VERSION = '2026-12-v1';

export interface SpeakerInput {
  nameAbbr: string;
  gender: Gender;
  age: number;
  occupation: string;
  /** 籍贯（省、市、区县） */
  nativeProvince: string;
  nativeCity: string;
  nativeCounty: string;
  /** 常住地（可写到乡镇） */
  residence: string;
  /** 在目标区县长期生活或成长 */
  longTermLocal: boolean;
  /** 父母为本地人 */
  parentsLocal: boolean;
  /** 学龄前就会说本地方言 */
  preschoolDialect: boolean;
  /** 会说其他地方的方言（会受干扰） */
  otherDialects: boolean;
  /** 识字 */
  literate: boolean;
  /** 已阅读并同意知情同意书 */
  consent: boolean;
}

export interface RegionNames {
  province: string;
  city: string;
  county: string;
}

/**
 * 年龄段：青年 20～39，中年 40～59，老年 60 及以上。
 * 甲方原文“老年 60 岁以上 / 中年 40～60 / 青年 20～40”边界有重叠，这里取 40、60 归入较大的一档，待甲方确认。
 */
export function ageBand(age: number): AgeBand | null {
  if (!Number.isInteger(age) || age < 20) return null;
  if (age < 40) return 'young';
  if (age < 60) return 'middle';
  return 'old';
}

export const AGE_BAND_LABEL: Record<AgeBand, string> = { young: '青年（20～39）', middle: '中年（40～59）', old: '老年（60+）' };

/** 返回不符合要求的原因列表；空数组表示可以建档 */
export function speakerProblems(s: SpeakerInput, region: RegionNames): string[] {
  const p: string[] = [];
  const name = (s.nameAbbr ?? '').trim();
  if (!name || name.length > 20) p.push('请填写姓名缩写或拼音（20 字以内）');
  if (s.gender !== 'male' && s.gender !== 'female') p.push('请选择性别');
  // 没填（空、0）和填错先报“请填写正确的年龄”，不要误报成“不收 20 岁以下”
  if (!Number.isInteger(s.age) || s.age <= 0 || s.age > 110) p.push('请填写正确的年龄');
  else if (s.age < 20) p.push('不收 20 岁以下的发音人');
  if (!OCCUPATIONS.includes(s.occupation as (typeof OCCUPATIONS)[number])) p.push('请选择职业');
  if (!s.nativeProvince?.trim() || !s.nativeCounty?.trim()) p.push('请填写籍贯（省、市、区县）');
  else if (!sameName(s.nativeCounty, region.county) || !sameName(s.nativeProvince, region.province)) {
    p.push(`籍贯须为本区县（${region.province}${region.city}${region.county}）`);
  }
  if (!s.residence?.trim()) p.push('请填写常住地');
  if (!s.longTermLocal) p.push('须在本区县长期生活或在本区县长大');
  if (!s.parentsLocal) p.push('父母须为本地人（外地迁居的不收）');
  if (!s.preschoolDialect) p.push('须从小（学龄前）就会说本地方言');
  if (s.otherDialects) p.push('会说其他地方方言的不收（容易受干扰）');
  if (!s.literate) p.push('须识字（要看着文本录音）');
  if (!s.consent) p.push('须阅读并同意知情同意书');
  return p;
}

/** “竹溪县”与“竹溪”、“湖北省”与“湖北”视为同一个 */
export function sameName(a: string, b: string) {
  const strip = (x: string) => x.trim().replace(/(省|市|自治区|特别行政区|壮族|回族|维吾尔|自治州|自治县|地区|盟|区|县|旗)$/u, '');
  return a.trim() === b.trim() || strip(a) === strip(b);
}

export interface DistributionInput {
  young: number;
  middle: number;
  old: number;
  male: number;
  female: number;
}

export interface DistributionCheck {
  ok: boolean;
  /** 各年龄段占比与允许范围 */
  bands: Array<{ band: AgeBand; ratio: number; min: number; max: number; ok: boolean }>;
  maxGenderRatio: number;
  genderOk: boolean;
  hints: string[];
}

/** 年龄 40/30/30，按绝对值 ±20 个百分点；单一性别 ≤70%（甲方《验收标准》统计项 6） */
export function checkDistribution(d: DistributionInput): DistributionCheck {
  const total = d.young + d.middle + d.old;
  const target: Record<AgeBand, number> = { old: 0.4, middle: 0.3, young: 0.3 };
  const bands = (['old', 'middle', 'young'] as AgeBand[]).map((band) => {
    const ratio = total ? d[band] / total : 0;
    const min = Math.max(0, target[band] - 0.2);
    const max = target[band] + 0.2;
    return { band, ratio, min, max, ok: total === 0 || (ratio >= min - 1e-9 && ratio <= max + 1e-9) };
  });
  const g = d.male + d.female;
  const maxGenderRatio = g ? Math.max(d.male, d.female) / g : 0;
  const genderOk = g === 0 || maxGenderRatio <= 0.7 + 1e-9;
  const hints: string[] = [];
  for (const b of bands) {
    if (b.ok) continue;
    hints.push(b.ratio < b.min ? `${AGE_BAND_LABEL[b.band]}偏少，请优先找这个年龄段` : `${AGE_BAND_LABEL[b.band]}偏多，先找其他年龄段`);
  }
  if (!genderOk) hints.push(d.male > d.female ? '男性偏多，请优先找女性' : '女性偏多，请优先找男性');
  return { ok: bands.every((b) => b.ok) && genderOk, bands, maxGenderRatio, genderOk, hints };
}

/**
 * 噪音场景（交付格式 extra_info.噪音场景）。标注团队基本都在安静环境录，只区分两种：
 * “无”= 正常无噪音背景；“有噪音”= 有背景噪音但能听清人声。导出时“有噪音”写成什么由导出模板配置。
 */
export const NOISE_SCENES = ['无', '有噪音'] as const;
export type NoiseScene = (typeof NOISE_SCENES)[number];

/** 同一区县同一发音人有效时长上限 2 小时（甲方），留 5 分钟余量，达到后不再派句子 */
export const SPEAKER_QUOTA_SEC = 2 * 3600 - 5 * 60;
