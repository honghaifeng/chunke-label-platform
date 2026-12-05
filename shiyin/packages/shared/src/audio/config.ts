/**
 * 机检阈值。默认值取自甲方《验收标准》《交付格式》；标注“初值”的是我们自定的，按真机和质检反馈再调。
 */
export interface QcConfig {
  /** 交付采样率（Hz） */
  targetSampleRate: number;
  /** 有效时长下限、上限（秒）——甲方：最短 2s，最长 1 分钟 */
  minVoiceSec: number;
  maxVoiceSec: number;
  /** 裁剪后语音前后各保留的真实底噪（毫秒），必须落在 [minEdgeSilenceMs, maxEdgeSilenceMs] */
  padMs: number;
  /** 句首/句尾静音范围（毫秒）——甲方：100～500ms */
  minEdgeSilenceMs: number;
  maxEdgeSilenceMs: number;
  /** 句中单段静音上限（毫秒）——甲方：不得超过 2s */
  maxMidSilenceMs: number;
  /** 句中静音总长 / 有效时长 上限——甲方：50% */
  maxSilenceRatio: number;
  /**
   * 开头按键声：录音开头 maxOnsetSec 内就出现、不长于 maxLenSec、之后安静至少 minGapSec 的短促声音，
   * 视为点“开始”时的按键声/触感反馈，裁剪时切掉。人从点按钮到开口远不止 0.1 秒，不会误切抢话。
   * 来源：小米澎湃OS 实测，开头 0～0.24s 有一声，1.61s 才开口（初值）
   */
  startArtifact: { maxOnsetSec: number; maxLenSec: number; minGapSec: number };
  /**
   * 刚打开的麦克风会先输出一段纯零，再淡入约 400ms（小米实测：273ms 纯零 + 从 -89dB 爬到 -47dB）。
   * 录音开头若有不短于 minZeroMs 的纯零，连同其后 fadeInMs 一起切掉，避免把淡入段当成底噪
   */
  micWarmup: { minZeroMs: number; fadeInMs: number };
  /** 连续数字零（完全无声）超过此值判为麦克风被系统中断（毫秒） */
  maxDigitalSilenceMs: number;
  /** 削波样本比例超过此值时警告（初值） */
  clipRatioWarn: number;
  /** 峰值低于此值（dBFS）时警告音量过低（初值） */
  minPeakDbfs: number;
  /** 信噪比低于此值（dB）时警告（初值） */
  minSnrDb: number;
  vad: VadConfig;
}

export interface VadConfig {
  /** 分帧步长（毫秒）。结算要求时间戳误差 ≤10ms，所以取 10ms */
  frameMs: number;
  /** 参考口径：帧能量高于底噪多少 dB 判为语音。机检结论以它为准（初值） */
  aboveNoiseDb: number;
  /**
   * 宽松口径（把气声、拖音也算语音）和严格口径（只算清晰的语音）。
   * 甲方机检用什么阈值不知道，裁剪时尽量让三种口径下的首尾静音都落在 100～500ms（初值）
   */
  liberalAboveNoiseDb: number;
  strictAboveNoiseDb: number;
  /** 语音判定的绝对下限（dBFS），防止底噪极低时把轻微响动当成语音（初值） */
  absMinDbfs: number;
  /** 估计底噪：先取这个分位数作为最安静的基准… */
  noisePercentile: number;
  /** …再取比基准高不超过这么多 dB 的帧，求中位数。这样估出来的底噪与录音长短无关 */
  quietBandDb: number;
  /** 短于此值的停顿视为句内正常停顿，并入语音（毫秒） */
  bridgeGapMs: number;
  /** 短于此值的孤立响动（点屏幕、咔哒声）不算语音（毫秒） */
  minSpeechRunMs: number;
}

export const DEFAULT_QC_CONFIG: QcConfig = {
  targetSampleRate: 16000,
  minVoiceSec: 2,
  maxVoiceSec: 60,
  padMs: 300,
  minEdgeSilenceMs: 100,
  maxEdgeSilenceMs: 500,
  maxMidSilenceMs: 2000,
  maxSilenceRatio: 0.5,
  startArtifact: { maxOnsetSec: 0.1, maxLenSec: 0.4, minGapSec: 0.8 },
  micWarmup: { minZeroMs: 10, fadeInMs: 400 },
  maxDigitalSilenceMs: 50,
  clipRatioWarn: 0.001,
  minPeakDbfs: -30,
  minSnrDb: 20,
  vad: {
    frameMs: 10,
    aboveNoiseDb: 10,
    liberalAboveNoiseDb: 6,
    strictAboveNoiseDb: 15,
    absMinDbfs: -55,
    noisePercentile: 0.1,
    quietBandDb: 6,
    bridgeGapMs: 200,
    minSpeechRunMs: 60,
  },
};

export function mergeQcConfig(override?: Partial<QcConfig> & { vad?: Partial<VadConfig> }): QcConfig {
  if (!override) return DEFAULT_QC_CONFIG;
  return {
    ...DEFAULT_QC_CONFIG,
    ...override,
    vad: { ...DEFAULT_QC_CONFIG.vad, ...(override.vad ?? {}) },
  };
}
