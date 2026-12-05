/**
 * 录音分析：语音检测（10ms 帧能量 VAD）、机检判定。
 * 手机端和服务端对同一个 WAV 运行同一份代码，结论必然一致。
 */
import { DEFAULT_QC_CONFIG, type QcConfig, type VadConfig } from './config';

export type IssueLevel = 'block' | 'warn';

export interface QcIssue {
  code: string;
  level: IssueLevel;
  message: string;
}

export interface VoiceSegment {
  startSec: number;
  endSec: number;
}

/** 某个口径下的语音起止（秒），没有语音时为 null */
export interface VoiceBounds {
  startSec: number;
  endSec: number;
}

export interface Analysis {
  sampleRate: number;
  /** 文件总时长 */
  durationSec: number;
  /** 是否检测到语音 */
  hasVoice: boolean;
  /** 语音起止（参考口径，相对文件开头），精度 = 帧长 */
  voiceStartSec: number;
  voiceEndSec: number;
  /** 有效时长 = 语音止 - 语音起 */
  voiceSec: number;
  headSilenceMs: number;
  tailSilenceMs: number;
  /** 宽松 / 严格口径下的语音起止，用来判断首尾是否有气声、拖音这类边界模糊的声音 */
  liberal: VoiceBounds | null;
  strict: VoiceBounds | null;
  /** 语音起止之间的停顿（参考口径） */
  longestMidSilenceMs: number;
  midSilenceMs: number;
  midSilenceRatio: number;
  segments: VoiceSegment[];
  peakDbfs: number;
  clipRatio: number;
  /** 最长一段连续数字零（毫秒）。真实麦克风的底噪不会出现长段纯零，出现说明麦克风被系统中断 */
  longestDigitalSilenceMs: number;
  noiseFloorDbfs: number;
  speechLevelDbfs: number;
  snrDb: number;
  issues: QcIssue[];
}

const DIGITAL_ZERO_DB = -100;
/** 保留 3 位小数，避免 0.1×1000=99.99999 这类浮点误差卡在 100ms 下限上 */
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** 每帧 RMS 能量（dBFS）。 */
export function frameEnergiesDb(samples: Float32Array, sampleRate: number, frameMs: number): Float32Array {
  const frameLen = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const n = Math.floor(samples.length / frameLen);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    const base = f * frameLen;
    for (let i = 0; i < frameLen; i++) {
      const s = samples[base + i];
      sum += s * s;
    }
    const rms = Math.sqrt(sum / frameLen);
    out[f] = rms > 0 ? 20 * Math.log10(rms) : -200;
  }
  return out;
}

/**
 * 估计底噪：取开头、结尾各 edgeMs 内帧能量的中位数，两者取低（排除数字零帧，部分手机麦克风刚启动时输出全零）。
 *
 * 为什么用首尾：录音流程保证首尾是底噪（开始前预录 0.6s、停止后再录 0.5s；裁剪后首尾也各留 100ms 以上），
 * 所以无论是裁剪前的长录音，还是裁剪后只剩几百毫秒静音的文件，首尾估出的都是同一段底噪。
 * 用全局分位数则会随静音所占比例漂移，裁剪前后能差 5dB 以上，导致手机端与服务端结论不一致。
 *
 * 两头都混进了语音（例如抢话又急停，整条从头说到尾）时，首尾中位数其实是人声电平；
 * 所以再与“全局低分位 + quietBandDb”取低：正常录音里首尾中位数更低，结论不变；首尾都是人声时落到后者。
 * 真机实测：小米 2.4 秒的抢话+急停录音，首尾估出 -36dB（人声），按此判成“没检测到说话”，修正后约 -41dB。
 */
export function estimateNoiseFloor(energies: Float32Array, v: Pick<VadConfig, 'frameMs' | 'noisePercentile' | 'quietBandDb'>, edgeMs = 100): number {
  const real = Array.from(energies).filter((e) => e > DIGITAL_ZERO_DB);
  if (!real.length) return -200;
  const k = Math.max(3, Math.round(edgeMs / v.frameMs));
  const med = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const edge = Math.min(med(real.slice(0, k)), med(real.slice(-k)));
  const sorted = [...real].sort((a, b) => a - b);
  const low = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * v.noisePercentile))];
  return Math.min(edge, low + v.quietBandDb);
}

/** 用给定阈值切出语音段：去掉短促响动，再把句内短停顿并进语音 */
function detectRuns(energies: Float32Array, threshold: number, v: VadConfig): Array<[number, number]> {
  const flags = new Uint8Array(energies.length);
  for (let i = 0; i < energies.length; i++) flags[i] = energies[i] > threshold ? 1 : 0;
  const minRun = Math.max(1, Math.round(v.minSpeechRunMs / v.frameMs));
  const bridge = Math.max(0, Math.round(v.bridgeGapMs / v.frameMs));
  return bridgeRuns(toRuns(flags).filter(([s, e]) => e - s >= minRun), bridge);
}

function thresholdFor(noise: number, aboveDb: number, v: VadConfig): number {
  // 绝对下限随口径一起平移，保证 宽松 ≤ 参考 ≤ 严格
  return Math.max(noise + aboveDb, v.absMinDbfs + (aboveDb - v.aboveNoiseDb));
}

export interface AnalyzeOptions {
  config?: QcConfig;
}

export function analyze(samples: Float32Array, sampleRate: number, opts: AnalyzeOptions = {}): Analysis {
  const cfg = opts.config ?? DEFAULT_QC_CONFIG;
  const v = cfg.vad;
  const frameSec = v.frameMs / 1000;
  const durationSec = samples.length / sampleRate;
  const energies = frameEnergiesDb(samples, sampleRate, v.frameMs);

  const noiseFloorDbfs = estimateNoiseFloor(energies, v);
  const runs = detectRuns(energies, thresholdFor(noiseFloorDbfs, v.aboveNoiseDb, v), v);
  const bounds = (rs: Array<[number, number]>): VoiceBounds | null =>
    rs.length ? { startSec: r3(rs[0][0] * frameSec), endSec: r3(Math.min(durationSec, rs[rs.length - 1][1] * frameSec)) } : null;
  const liberal = bounds(detectRuns(energies, thresholdFor(noiseFloorDbfs, v.liberalAboveNoiseDb, v), v));
  const strict = bounds(detectRuns(energies, thresholdFor(noiseFloorDbfs, v.strictAboveNoiseDb, v), v));

  const peak = peakAbs(samples);
  const peakDbfs = peak > 0 ? 20 * Math.log10(peak) : -200;
  const clipRatio = computeClipRatio(samples);
  const longestDigitalSilenceMs = r3((longestZeroRun(samples) / sampleRate) * 1000);

  const issues: QcIssue[] = [];
  if (runs.length === 0) {
    issues.push(
      longestDigitalSilenceMs > cfg.maxDigitalSilenceMs
        ? { code: 'digital_silence', level: 'block', message: '麦克风没有声音（可能被系统收回，例如锁屏后），请重录' }
        : { code: 'no_voice', level: 'block', message: '没有检测到说话声，请重录' },
    );
    return {
      sampleRate, durationSec, hasVoice: false,
      voiceStartSec: 0, voiceEndSec: 0, voiceSec: 0,
      headSilenceMs: durationSec * 1000, tailSilenceMs: 0, liberal, strict,
      longestMidSilenceMs: 0, midSilenceMs: 0, midSilenceRatio: 0,
      segments: [], peakDbfs, clipRatio, longestDigitalSilenceMs, noiseFloorDbfs, speechLevelDbfs: -200, snrDb: 0, issues,
    };
  }

  const voiceStartSec = r3(runs[0][0] * frameSec);
  const voiceEndSec = r3(Math.min(durationSec, runs[runs.length - 1][1] * frameSec));
  const voiceSec = r3(voiceEndSec - voiceStartSec);
  let midSilenceFrames = 0;
  let longestGap = 0;
  for (let i = 1; i < runs.length; i++) {
    const gap = runs[i][0] - runs[i - 1][1];
    midSilenceFrames += gap;
    if (gap > longestGap) longestGap = gap;
  }
  const midSilenceMs = midSilenceFrames * v.frameMs;
  const longestMidSilenceMs = longestGap * v.frameMs;
  const midSilenceRatio = voiceSec > 0 ? midSilenceMs / 1000 / voiceSec : 0;

  // 语音电平：参考口径下语音帧的功率平均
  const refThreshold = thresholdFor(noiseFloorDbfs, v.aboveNoiseDb, v);
  let pow = 0;
  let cnt = 0;
  for (const [s, e] of runs) for (let i = s; i < e; i++) if (energies[i] > refThreshold) { pow += 10 ** (energies[i] / 10); cnt++; }
  const speechLevelDbfs = cnt ? 10 * Math.log10(pow / cnt) : -200;
  const snrDb = speechLevelDbfs - Math.max(noiseFloorDbfs, -120);

  const headSilenceMs = r3(voiceStartSec * 1000);
  const tailSilenceMs = r3((durationSec - voiceEndSec) * 1000);
  const { minEdgeSilenceMs: lo, maxEdgeSilenceMs: hi } = cfg;

  if (voiceSec < cfg.minVoiceSec) issues.push({ code: 'too_short', level: 'block', message: `有效时长 ${voiceSec.toFixed(2)} 秒，不足 ${cfg.minVoiceSec} 秒` });
  if (voiceSec > cfg.maxVoiceSec) issues.push({ code: 'too_long', level: 'block', message: `有效时长 ${voiceSec.toFixed(2)} 秒，超过 ${cfg.maxVoiceSec} 秒` });
  if (longestDigitalSilenceMs > cfg.maxDigitalSilenceMs) issues.push({ code: 'digital_silence', level: 'block', message: `录音中有 ${Math.round(longestDigitalSilenceMs)}ms 完全无声（麦克风被系统中断），请重录` });
  if (headSilenceMs < lo) issues.push({ code: 'head_short', level: 'block', message: `开头留白只有 ${Math.round(headSilenceMs)}ms：一开始就有声音（抢话或环境声），请安静等“请说话”亮起后再开口` });
  if (tailSilenceMs < lo) issues.push({ code: 'tail_short', level: 'block', message: `结尾留白只有 ${Math.round(tailSilenceMs)}ms，请说完停顿一下再点停止` });
  if (headSilenceMs > hi) issues.push({ code: 'head_long', level: 'block', message: `开头静音 ${Math.round(headSilenceMs)}ms，超过 ${hi}ms` });
  if (tailSilenceMs > hi) issues.push({ code: 'tail_long', level: 'block', message: `结尾静音 ${Math.round(tailSilenceMs)}ms，超过 ${hi}ms` });
  if (longestMidSilenceMs > cfg.maxMidSilenceMs) issues.push({ code: 'mid_gap', level: 'block', message: `句中有 ${(longestMidSilenceMs / 1000).toFixed(1)} 秒的停顿，超过 ${cfg.maxMidSilenceMs / 1000} 秒` });
  if (midSilenceRatio > cfg.maxSilenceRatio) issues.push({ code: 'silence_ratio', level: 'block', message: `句中静音占有效时长 ${(midSilenceRatio * 100).toFixed(0)}%，超过 ${cfg.maxSilenceRatio * 100}%` });

  // 首尾在宽松/严格口径下是否也合格。不合格说明首尾有气声、拖音，换一个阈值的机检可能判得不一样
  const edgeOk = (ms: number) => ms >= lo && ms <= hi;
  // 只在参考口径已经合格时提示，否则与上面的拦截项重复
  if (liberal && strict && edgeOk(headSilenceMs) && edgeOk(tailSilenceMs)) {
    const headAmbiguous = !edgeOk(r3(liberal.startSec * 1000)) || !edgeOk(r3(strict.startSec * 1000));
    const tailAmbiguous = !edgeOk(r3((durationSec - liberal.endSec) * 1000)) || !edgeOk(r3((durationSec - strict.endSec) * 1000));
    if (headAmbiguous || tailAmbiguous) {
      const where = headAmbiguous && tailAmbiguous ? '开头和结尾' : headAmbiguous ? '开头' : '结尾';
      issues.push({ code: 'edge_ambiguous', level: 'warn', message: `${where}有气声或拖音，甲方机检可能判为静音过长/过短，建议重录` });
    }
  }

  if (clipRatio > cfg.clipRatioWarn) issues.push({ code: 'clipping', level: 'warn', message: '声音过大出现削波，请离麦克风远一点' });
  if (peakDbfs < cfg.minPeakDbfs) issues.push({ code: 'too_quiet', level: 'warn', message: '音量偏低，请靠近麦克风' });
  if (snrDb < cfg.minSnrDb) issues.push({ code: 'low_snr', level: 'warn', message: `信噪比 ${snrDb.toFixed(0)}dB 偏低，背景较吵或声音太小` });

  return {
    sampleRate, durationSec, hasVoice: true,
    voiceStartSec, voiceEndSec, voiceSec,
    headSilenceMs, tailSilenceMs, liberal, strict,
    longestMidSilenceMs, midSilenceMs, midSilenceRatio,
    segments: runs.map(([s, e]) => ({ startSec: s * frameSec, endSec: Math.min(durationSec, e * frameSec) })),
    peakDbfs, clipRatio, longestDigitalSilenceMs, noiseFloorDbfs, speechLevelDbfs, snrDb, issues,
  };
}

export interface TrimPlan {
  startSec: number;
  endSec: number;
}

/**
 * 决定裁剪位置（只裁不补）。目标：参考口径下首尾各约 padMs；
 * 同时尽量让宽松口径的首尾 ≥ 下限（不切掉轻声），严格口径的首尾 ≤ 上限（气声不被当成超长静音）。
 * 三者无法同时满足时，以参考口径居中为准，交给 analyze 给出 edge_ambiguous 警告。
 */
export function planTrim(a: Analysis, cfg: QcConfig = DEFAULT_QC_CONFIG): TrimPlan {
  if (!a.hasVoice) return { startSec: 0, endSec: a.durationSec };
  const pad = cfg.padMs / 1000;
  // 离上下限各留 20ms 余量，不正好卡在边界上
  const margin = 0.02;
  const lo = cfg.minEdgeSilenceMs / 1000 + margin;
  const hi = cfg.maxEdgeSilenceMs / 1000 - margin;
  const lib = a.liberal ?? { startSec: a.voiceStartSec, endSec: a.voiceEndSec };
  const str = a.strict ?? { startSec: a.voiceStartSec, endSec: a.voiceEndSec };

  // 开头：裁剪点 c 需满足 c ≤ 宽松起点 - lo，且 c ≥ 严格起点 - hi
  const headMax = lib.startSec - lo;
  const headMin = Math.min(str.startSec, a.voiceStartSec) - hi;
  let start = a.voiceStartSec - pad;
  if (headMin <= headMax) start = clamp(start, headMin, headMax);
  // 结尾：裁剪点 c 需满足 c ≥ 宽松终点 + lo，且 c ≤ 严格终点 + hi
  const tailMin = lib.endSec + lo;
  const tailMax = Math.max(str.endSec, a.voiceEndSec) + hi;
  let end = a.voiceEndSec + pad;
  if (tailMin <= tailMax) end = clamp(end, tailMin, tailMax);

  return { startSec: Math.max(0, start), endSec: Math.min(a.durationSec, end) };
}

/**
 * 开头按键声：第一段声音在录音开头就出现、很短、之后安静很久才是第二段。
 * 返回建议的切除点（按键声结束与下一段语音的中点），没有则返回 null。
 */
export function detectStartArtifact(a: Analysis, cfg: QcConfig = DEFAULT_QC_CONFIG): { endSec: number; cutSec: number } | null {
  const [first, next] = a.segments;
  if (!first || !next) return null;
  const { maxOnsetSec, maxLenSec, minGapSec } = cfg.startArtifact;
  if (first.startSec > maxOnsetSec || first.endSec - first.startSec > maxLenSec) return null;
  const gap = next.startSec - first.endSec;
  if (gap < minGapSec) return null;
  return { endSec: first.endSec, cutSec: r3(first.endSec + gap / 2) };
}

function longestZeroRun(samples: Float32Array): number {
  let best = 0;
  let run = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] === 0) {
      run++;
      if (run > best) best = run;
    } else run = 0;
  }
  return best;
}

export function computeClipRatio(samples: Float32Array, limit = 0.999): number {
  if (!samples.length) return 0;
  let n = 0;
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) >= limit) n++;
  return n / samples.length;
}

function clamp(x: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, x));
}

function peakAbs(samples: Float32Array): number {
  let p = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > p) p = a;
  }
  return p;
}

function toRuns(flags: Uint8Array): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] && start < 0) start = i;
    else if (!flags[i] && start >= 0) { runs.push([start, i]); start = -1; }
  }
  if (start >= 0) runs.push([start, flags.length]);
  return runs;
}

function bridgeRuns(runs: Array<[number, number]>, maxGap: number): Array<[number, number]> {
  if (!runs.length) return runs;
  const out: Array<[number, number]> = [[runs[0][0], runs[0][1]]];
  for (let i = 1; i < runs.length; i++) {
    const prev = out[out.length - 1];
    if (runs[i][0] - prev[1] < maxGap) prev[1] = runs[i][1];
    else out.push([runs[i][0], runs[i][1]]);
  }
  return out;
}
