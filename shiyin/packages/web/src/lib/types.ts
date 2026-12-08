export interface RegionItem {
  id: number;
  dialect: string;
  dialectPy: string;
  area: string;
  province: string;
  provincePy: string;
  city: string;
  cityPy: string;
  county: string;
  countyPy: string;
  isTrial: boolean;
  batch: string;
  active: boolean;
  sentenceTotal: number;
  sentenceDone: number;
  speakerCount: number;
  voiceSec: number;
}

export interface SpeakerItem {
  id: number;
  code: string;
  nameAbbr: string;
  gender: 'male' | 'female';
  age: number;
  band: 'young' | 'middle' | 'old' | null;
  occupation: string;
  voiceSec: number;
  recordings: number;
  quotaLeftSec: number;
  createdAt: string;
}

export interface Distribution {
  counts: { young: number; middle: number; old: number; male: number; female: number };
  total: number;
  ok: boolean;
  bands: Array<{ band: 'young' | 'middle' | 'old'; ratio: number; min: number; max: number; ok: boolean }>;
  maxGenderRatio: number;
  genderOk: boolean;
  hints: string[];
}

export interface Task {
  sentenceId: number;
  seq: number;
  textDialect: string;
  textMandarin: string;
  category: 'normal' | 'long' | 'number' | 'proper';
  leaseUntil: string;
}

export const regionName = (r: Pick<RegionItem, 'province' | 'city' | 'county'>) => `${r.province}${r.city}${r.county}`;

/** 统计卡片用：数值和单位分开（单位随大小变：秒 / 分钟 / 小时），和表格里的 fmtHours 口径一致 */
export function durParts(sec: number): [string, string] {
  const [v, u] = fmtHours(sec).split(' ');
  return [v, u];
}
export function fmtHours(sec: number): string {
  // 先按显示精度四舍五入再判断单位：59.6 秒显示“1.0 分钟”而不是“60 秒”，59.97 分钟显示“1.00 小时”而不是“60.0 分钟”
  const s = Math.round(sec);
  if (s < 60) return `${s} 秒`;
  const min = Math.round(sec / 6) / 10;
  if (min < 60) return `${min.toFixed(1)} 分钟`;
  return `${(sec / 3600).toFixed(2)} 小时`;
}

export const CATEGORY_LABEL: Record<string, string> = { normal: '普通', long: '长难句', number: '数字', proper: '专有名词' };
export const BAND_LABEL: Record<string, string> = { young: '青年', middle: '中年', old: '老年' };
export const GENDER_LABEL: Record<string, string> = { male: '男', female: '女' };
export const STATUS_LABEL: Record<string, string> = {
  pending_review: '已录', machine_failed: '机检未过（未提交）', approved: '已通过', rejected: '已驳回', superseded: '已被重录替换',
  available: '待派发', assigned: '录制中', done: '已录', disabled: '已停用',
};

export const RECORDING_STATUS: Record<string, { label: string; tone: string }> = {
  pending_review: { label: '待审核', tone: 'blue' },
  approved: { label: '已通过', tone: 'ok' },
  machine_failed: { label: '机检未过', tone: 'bad' },
  rejected: { label: '已驳回', tone: 'bad' },
  superseded: { label: '被重录替换', tone: '' },
  released: { label: '已释放', tone: 'warn' },
};
/** 状态标识的颜色见 base.css 的 .tag.st-*：未发布灰（虚线）、待领取青、录制中蓝（呼吸点）、待审核橙、已通过绿 */
export const PACKAGE_STATUS: Record<string, { label: string; tone: string }> = {
  open: { label: '待领取', tone: 'st st-open' },
  claimed: { label: '录制中', tone: 'st st-claimed' },
  submitted: { label: '待审核', tone: 'st st-submitted' },
  approved: { label: '已通过', tone: 'st st-approved' },
};
/** 还没发布的任务包 */
export const UNPUBLISHED = { label: '未发布', tone: 'st st-draft' };
/** 批次状态：未发布灰（虚线）、已发布实心绿、已结束石板灰 */
export const BATCH_STATUS = {
  draft: { label: '未发布', tone: 'st st-draft' },
  published: { label: '已发布', tone: 'st st-live' },
  closed: { label: '已结束', tone: 'st st-closed' },
} as const;
export const CLAIM_OUTCOME: Record<string, string> = {
  approved: '审核通过', expired: '超时释放', released: '主动放弃', reclaimed: '管理员重新委派', voided: '作废重发',
};

/** 任务包时限：12 → “12 小时”；0.1 → “6 分钟” */
export const fmtLimit = (h: number) => (h >= 1 ? `${Math.round(h * 10) / 10} 小时` : `${Math.max(1, Math.round(h * 60))} 分钟`);

/** 距截止还剩多久：“11 小时 23 分”；已过期返回“已超时” */
export function fmtLeft(deadline: string | null | undefined, now = Date.now()): string {
  if (!deadline) return '';
  const ms = new Date(deadline).getTime() - now;
  if (ms <= 0) return '已超时';
  const m = Math.floor(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分钟`;
}
export const leftUrgent = (deadline: string | null | undefined, now = Date.now()) => !!deadline && new Date(deadline).getTime() - now < 2 * 3600_000;

/** 日期时间：今年的只显示“月/日 时:分”，不是今年的带上年份 */
export const fmtDateTime = (s: string | null | undefined) => {
  if (!s) return '—';
  const d = new Date(s);
  return d.toLocaleString('zh-CN', {
    hour12: false, year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
};

/** 任务包显示名：管理员改过名就用名字，否则“第 N 包” */
export const pkgName = (p: { seq: number; name?: string | null }) => p.name || `第 ${p.seq} 包`;
