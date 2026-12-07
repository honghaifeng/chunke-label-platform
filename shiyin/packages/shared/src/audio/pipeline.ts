/**
 * 录完之后的处理链：原生采样率 → 16k → VAD → 规划裁剪 → 封装 WAV → 对 WAV 本身复检。
 *
 * 最终结论来自“把生成的 WAV 解码后再分析”，与服务端拿到文件后做的事完全相同，
 * 所以手机端说通过，服务端一定也通过。
 */
import { analyze, computeClipRatio, detectStartArtifact, planTrim, type Analysis } from './analyze';
import { DEFAULT_QC_CONFIG, type QcConfig } from './config';
import { resample } from './resample';
import { decodeWav, encodeWav16 } from './wav';

export interface ProcessResult {
  /** 裁剪后的 16k 样本 */
  samples: Float32Array;
  wav: Uint8Array;
  /** 裁剪前（16k 全长）的分析，用来排查 */
  raw: Analysis;
  /** 对最终 WAV 的分析，以它为准 */
  final: Analysis;
  trimOffsetSec: number;
  /** 裁剪后复检不在目标范围时会微调重裁，这里记录用了几轮 */
  trimRounds: number;
  /** 切掉的开头按键声结束位置（秒），没有则为 null */
  startArtifactSec: number | null;
  /** 切掉的麦克风预热段（开头纯零 + 淡入）长度（秒），没有则为 0 */
  warmupCutSec: number;
  timingsMs: { resample: number; analyze: number; encode: number; total: number };
  passed: boolean;
}

const MAX_TRIM_ROUNDS = 3;

export function processRecording(
  native: Float32Array,
  nativeRate: number,
  config: QcConfig = DEFAULT_QC_CONFIG,
  now: () => number = () => performance.now(),
): ProcessResult {
  const t0 = now();
  const warmup = warmupLength(native, nativeRate, config);
  if (warmup > 0) native = native.subarray(warmup);
  const nativeClip = computeClipRatio(native);
  const pcm = resample(native, nativeRate, config.targetSampleRate);
  const t1 = now();
  const sr = config.targetSampleRate;
  const raw = analyze(pcm, sr, { config });
  // 开头的按键声切掉后，在剩下的部分上重新分析并规划裁剪
  const artifact = detectStartArtifact(raw, config);
  const base = artifact ? artifact.cutSec : 0;
  const planBasis = artifact ? analyze(pcm.subarray(Math.floor(base * sr)), sr, { config }) : raw;
  const plan = planTrim(planBasis, config);
  let startSec = plan.startSec + base;
  let endSec = plan.endSec + base;

  // 裁剪后底噪帧变少，估计值可能略有漂移，导致首尾判定与预期不同；按复检结果微调裁剪点，最多 3 轮
  let wav: Uint8Array = new Uint8Array(0);
  let final = raw;
  let rounds = 0;
  let encodeMs = 0;
  const pad = config.padMs / 1000;
  const lo = config.minEdgeSilenceMs / 1000;
  const hi = config.maxEdgeSilenceMs / 1000;
  while (rounds < MAX_TRIM_ROUNDS) {
    rounds++;
    const a = Math.max(0, Math.floor(startSec * sr));
    const b = Math.min(pcm.length, Math.ceil(endSec * sr));
    const te = now();
    wav = encodeWav16(pcm.subarray(a, b), sr);
    encodeMs += now() - te;
    final = analyze(decodeWav(wav).samples, sr, { config });
    if (!final.hasVoice) break;
    const head = final.headSilenceMs / 1000;
    const tail = final.tailSilenceMs / 1000;
    const headOff = head < lo || head > hi;
    const tailOff = tail < lo || tail > hi;
    if (!headOff && !tailOff) break;
    // 能调的才调：开头只能往后裁（或退回到原始录音允许的位置），结尾同理
    const nextStart = headOff ? Math.max(base, startSec + (head - pad)) : startSec;
    const nextEnd = tailOff ? Math.min(raw.durationSec, endSec - (tail - pad)) : endSec;
    if (Math.abs(nextStart - startSec) < 0.005 && Math.abs(nextEnd - endSec) < 0.005) break;
    startSec = nextStart;
    endSec = nextEnd;
  }
  const t2 = now();

  // 削波在原始采样率上看更准；如果原始信号削波而 16k 上没体现出来，补一条警告
  if (nativeClip > config.clipRatioWarn && !final.issues.some((i) => i.code === 'clipping')) {
    final = { ...final, issues: [...final.issues, { code: 'clipping', level: 'warn', message: '声音过大出现削波，请离麦克风远一点' }] };
  }
  const trimmed = pcm.subarray(Math.max(0, Math.floor(startSec * sr)), Math.min(pcm.length, Math.ceil(endSec * sr)));
  return {
    samples: trimmed,
    wav,
    raw,
    final,
    trimOffsetSec: Math.max(0, Math.floor(startSec * sr)) / sr,
    trimRounds: rounds,
    startArtifactSec: artifact ? artifact.endSec : null,
    warmupCutSec: warmup / nativeRate,
    timingsMs: { resample: t1 - t0, analyze: t2 - t1 - encodeMs, encode: encodeMs, total: t2 - t0 },
    passed: !final.issues.some((i) => i.level === 'block'),
  };
}

/** 开头纯零不短于 minZeroMs 时，返回要切掉的样本数（纯零 + 淡入），否则 0。最多切到总长的一半 */
function warmupLength(x: Float32Array, rate: number, cfg: QcConfig): number {
  let z = 0;
  while (z < x.length && x[z] === 0) z++;
  if (z < (cfg.micWarmup.minZeroMs / 1000) * rate) return 0;
  return Math.min(Math.floor(x.length / 2), z + Math.round((cfg.micWarmup.fadeInMs / 1000) * rate));
}
