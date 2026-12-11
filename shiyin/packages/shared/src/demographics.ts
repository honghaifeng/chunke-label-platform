/**
 * 发音人结构（年龄段、性别）。甲方要求每个区县：
 * - 年龄：老年（60 岁以上）40%、中年（40～59 岁）30%、青年（20～39 岁）30%，各上下浮动 20%；
 *   “上下浮动 20%”按目标值的 20% 算：老年 32%～48%，中年、青年 24%～36%。
 * - 性别：单一性别不超过 70%。
 * 占比按录音时长算（数据大屏用有效录音：录制中 + 待审核 + 已通过）；没填年龄 / 性别的不进分母，单独列出。
 */
export type AgeGroup = 'old' | 'mid' | 'young';
export const AGE_GROUPS: ReadonlyArray<{ key: AgeGroup; label: string; name: string; target: number }> = [
  { key: 'old', label: '老', name: '老年（60 岁以上）', target: 0.4 },
  { key: 'mid', label: '中', name: '中年（40～59 岁）', target: 0.3 },
  { key: 'young', label: '青', name: '青年（20～39 岁）', target: 0.3 },
];
export const AGE_FLOAT = 0.2;
export const GENDER_MAX = 0.7;

export function ageGroupOf(age: number | null | undefined): AgeGroup | null {
  if (age == null || !Number.isFinite(Number(age))) return null;
  const a = Number(age);
  return a >= 60 ? 'old' : a >= 40 ? 'mid' : 'young';
}

export interface Demo { old: number; mid: number; young: number; ageUnknown: number; male: number; female: number; genderUnknown: number }
export const emptyDemo = (): Demo => ({ old: 0, mid: 0, young: 0, ageUnknown: 0, male: 0, female: 0, genderUnknown: 0 });

/** 把一个人的 v（时长或人数）加到对应年龄段、性别 */
export function addDemo(d: Demo, p: { age?: number | null; gender?: string | null } | undefined, v: number) {
  d[ageGroupOf(p?.age) ?? 'ageUnknown'] += v;
  d[p?.gender === 'male' ? 'male' : p?.gender === 'female' ? 'female' : 'genderUnknown'] += v;
}
export function sumDemo(list: Array<Demo | undefined | null>): Demo {
  const o = emptyDemo();
  for (const d of list) if (d) for (const k of Object.keys(o) as Array<keyof Demo>) o[k] += Number(d[k]) || 0;
  return o;
}

export interface DemoCheck {
  ages: Array<{ key: AgeGroup; label: string; name: string; target: number; lo: number; hi: number; value: number; share: number; ok: boolean }>;
  gender: { male: number; female: number; maleShare: number; femaleShare: number; ok: boolean };
  ageKnown: number;
  genderKnown: number;
  /** 有数据且年龄段、性别都在范围内 */
  ok: boolean;
  /** 偏离程度（排序用）：各项超出范围的百分点之和 */
  off: number;
}
export function demoCheck(d: Demo): DemoCheck {
  const ageKnown = d.old + d.mid + d.young;
  const genderKnown = d.male + d.female;
  let off = 0;
  const ages = AGE_GROUPS.map((g) => {
    const lo = g.target * (1 - AGE_FLOAT);
    const hi = g.target * (1 + AGE_FLOAT);
    const share = ageKnown ? d[g.key] / ageKnown : 0;
    const ok = !ageKnown || (share >= lo - 1e-9 && share <= hi + 1e-9);
    if (ageKnown) off += Math.max(0, lo - share, share - hi);
    return { ...g, lo, hi, value: d[g.key], share, ok };
  });
  const maleShare = genderKnown ? d.male / genderKnown : 0;
  const femaleShare = genderKnown ? d.female / genderKnown : 0;
  const gOk = !genderKnown || Math.max(maleShare, femaleShare) <= GENDER_MAX + 1e-9;
  if (genderKnown) off += Math.max(0, Math.max(maleShare, femaleShare) - GENDER_MAX);
  return { ages, gender: { male: d.male, female: d.female, maleShare, femaleShare, ok: gOk }, ageKnown, genderKnown, ok: ages.every((a) => a.ok) && gOk, off };
}
