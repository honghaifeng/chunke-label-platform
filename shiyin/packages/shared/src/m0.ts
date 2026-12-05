/**
 * M0 真机验证：一条测试录音的实测报告。手机端生成，随 WAV 一起上传，服务端补上复核结果。
 */
import type { Analysis } from './audio/analyze';

export const M0_TEST_ITEMS = [
  { key: 'normal', label: '安静环境正常说话', hint: '正常读一句 5～15 秒的话' },
  { key: 'noise', label: '嘈杂环境', hint: '开着电视/在路边录一句，回放听噪声有没有被压掉' },
  { key: 'ramp', label: '音量由小到大', hint: '从很轻说到很大声，回放听音量有没有被自动拉平' },
  { key: 'long', label: '长句（接近 60 秒）', hint: '连续说 50 秒左右，看处理耗时和是否完整' },
  { key: 'interrupt', label: '中断', hint: '录音中锁屏、切到别的应用或接电话，看页面是否提示' },
  { key: 'weaknet', label: '弱网/断网上传', hint: '关掉网络录几条，再打开网络，看是否自动补传' },
  { key: 'early', label: '抢话/急停', hint: '提示亮起前就开口，或话没说完就点停止，看能否拦住' },
] as const;

export type M0TestItem = (typeof M0_TEST_ITEMS)[number]['key'];

export type Tri = 'yes' | 'no' | 'unsure' | '';

export interface M0Report {
  /** 客户端生成的 UUID，也用作文件名 */
  id: string;
  clientCreatedAt: string;
  tester: string;
  /** 测试人手填的机型，例如“华为 Mate 60 / 鸿蒙 4.2 / 自带浏览器” */
  deviceLabel: string;
  userAgent: string;
  testItem: M0TestItem;
  notes: string;
  /** 主观判断：噪声是否被压掉、音量是否被拉平 */
  subjective: { noiseSuppressed: Tri; volumeLeveled: Tri };

  audio: {
    contextSampleRate: number;
    /** 请求的约束 */
    requested: { echoCancellation: boolean; noiseSuppression: boolean; autoGainControl: boolean };
    /** track.getSettings() 回读值，浏览器不报告时为 null */
    applied: { echoCancellation: boolean | null; noiseSuppression: boolean | null; autoGainControl: boolean | null };
    settingsRaw: Record<string, unknown>;
    capabilitiesRaw: Record<string, unknown> | null;
    trackLabel: string;
    /** 原生采样率下的总录音时长 */
    capturedSec: number;
  };

  /** 录音过程中发生的中断（锁屏、切后台、轨道结束、AudioContext 被挂起） */
  interruptions: string[];
  processing: { resample: number; analyze: number; encode: number; total: number };
  trimOffsetSec: number;
  /** 裁剪微调轮数（旧版本报告没有此字段） */
  trimRounds?: number;
  /** 切掉的开头按键声结束位置（秒）；旧版本报告没有此字段 */
  startArtifactSec?: number | null;
  /** 切掉的麦克风预热段（秒）；旧版本报告没有此字段 */
  warmupCutSec?: number;
  raw: Analysis;
  final: Analysis;
  passed: boolean;
}

export interface M0ServerCheck {
  receivedAt: string;
  bytes: number;
  sha256: string;
  wav: {
    formatTag: number;
    isPcm: boolean;
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
    durationSec: number;
  } | null;
  error: string | null;
  analysis: Analysis | null;
  passed: boolean;
  /** 与手机端结果差异较大的指标 */
  mismatches: string[];
}

export interface M0StoredReport extends M0Report {
  server: M0ServerCheck;
}
