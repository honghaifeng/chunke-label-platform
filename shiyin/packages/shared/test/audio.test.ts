import { describe, expect, it } from 'vitest';
import {
  analyze,
  decodeWav,
  DEFAULT_QC_CONFIG,
  encodeWav16,
  estimateNoiseFloor,
  frameEnergiesDb,
  processRecording,
  readWavInfo,
  resample,
  WavError,
} from '../src';

// ---------- 合成信号 ----------

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296 - 0.5;
  };
}

/**
 * 按 [类型, 秒] 拼接：'n' = 底噪（约 -60dBFS），'s' = 语音替身（约 -20dBFS 的宽带噪声），
 * 'z' = 数字零，数字 = 指定幅度（比如气声、拖音：比底噪高几 dB）
 */
type Part = ['n' | 's' | 'z' | number, number];
const NOISE_AMP = 0.0035;
/** 比底噪高 db 分贝的幅度 */
const aboveNoise = (db: number) => NOISE_AMP * 10 ** (db / 20);

function synth(rate: number, parts: Part[], seed = 1): Float32Array {
  const r = rng(seed);
  const total = parts.reduce((a, [, d]) => a + Math.round(d * rate), 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const [kind, dur] of parts) {
    const n = Math.round(dur * rate);
    const amp = typeof kind === 'number' ? kind : kind === 's' ? 0.35 : kind === 'n' ? NOISE_AMP : 0;
    for (let i = 0; i < n; i++) out[o++] = r() * amp;
  }
  return out;
}

function sine(rate: number, freq: number, sec: number, amp = 0.5): Float32Array {
  const out = new Float32Array(Math.round(rate * sec));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

function rms(x: Float32Array, from = 0, to = x.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / (to - from));
}

const codes = (a: { issues: { code: string }[] }) => a.issues.map((i) => i.code);

// ---------- WAV ----------

describe('wav', () => {
  it('16 位编码后能原样解出', () => {
    const x = sine(16000, 440, 0.5);
    const bytes = encodeWav16(x, 16000);
    const info = readWavInfo(bytes);
    expect(info).toMatchObject({ isPcm: true, channels: 1, sampleRate: 16000, bitsPerSample: 16, frames: x.length });
    const d = decodeWav(bytes);
    let maxErr = 0;
    for (let i = 0; i < x.length; i++) maxErr = Math.max(maxErr, Math.abs(d.samples[i] - x[i]));
    expect(maxErr).toBeLessThan(1 / 32000);
  });

  it('越界样本被钳位，不会翻转', () => {
    const d = decodeWav(encodeWav16(new Float32Array([1.5, -1.5]), 16000));
    expect(d.samples[0]).toBeCloseTo(32767 / 32768, 5);
    expect(d.samples[1]).toBe(-1);
  });

  it('非 WAV 和非 PCM 会被拒绝', () => {
    expect(() => readWavInfo(new TextEncoder().encode('hello world, not a wav'))).toThrow(WavError);
    const bytes = encodeWav16(new Float32Array(10), 16000);
    new DataView(bytes.buffer).setUint16(20, 3, true); // IEEE float
    expect(() => decodeWav(bytes)).toThrow(/不是 PCM/);
  });

  it('跳过 fmt 和 data 之间的 LIST 块', () => {
    const base = encodeWav16(sine(16000, 300, 0.1), 16000);
    const list = new Uint8Array([0x4c, 0x49, 0x53, 0x54, 4, 0, 0, 0, 1, 2, 3, 4]);
    const bytes = new Uint8Array(base.length + list.length);
    bytes.set(base.subarray(0, 36), 0);
    bytes.set(list, 36);
    bytes.set(base.subarray(36), 36 + list.length);
    expect(readWavInfo(bytes).frames).toBe(1600);
  });
});

// ---------- 重采样 ----------

describe('resample', () => {
  for (const src of [48000, 44100]) {
    it(`${src}→16k：通带内的正弦幅度不变`, () => {
      for (const f of [300, 1000, 3000, 6000]) {
        const y = resample(sine(src, f, 1), src, 16000);
        expect(y.length).toBe(Math.floor(src * (16000 / src)));
        const amp = rms(y, 2000, y.length - 2000) * Math.SQRT2;
        expect(amp, `${f}Hz`).toBeGreaterThan(0.5 * 0.97);
        expect(amp, `${f}Hz`).toBeLessThan(0.5 * 1.03);
      }
      // 截止约 7.5kHz，7kHz 落在过渡带起点，允许 1.5dB 以内的衰减
      const y7 = resample(sine(src, 7000, 1), src, 16000);
      const db7 = 20 * Math.log10((rms(y7, 2000, y7.length - 2000) * Math.SQRT2) / 0.5);
      expect(db7).toBeGreaterThan(-1.5);
    });

    it(`${src}→16k：8kHz 以上的成分被滤掉，不会混叠`, () => {
      for (const f of [9000, 12000, 15000]) {
        const y = resample(sine(src, f, 1), src, 16000);
        const level = 20 * Math.log10(rms(y, 2000, y.length - 2000) / (0.5 / Math.SQRT2));
        expect(level, `${f}Hz`).toBeLessThan(-50);
      }
    });
  }

  it('同采样率直接复制', () => {
    const x = sine(16000, 1000, 0.1);
    expect(Array.from(resample(x, 16000, 16000))).toEqual(Array.from(x));
  });
});

// ---------- 分析与机检 ----------

describe('analyze', () => {
  const R = 16000;

  it('正常录音：找到语音起止，没有问题', () => {
    const a = analyze(synth(R, [['n', 0.6], ['s', 5], ['n', 0.4]]), R);
    expect(a.hasVoice).toBe(true);
    expect(a.voiceStartSec).toBeCloseTo(0.6, 1);
    expect(a.voiceEndSec).toBeCloseTo(5.6, 1);
    expect(a.snrDb).toBeGreaterThan(30);
    // 未裁剪的原始录音首部 600ms > 500ms，所以会报 head_long，这是裁剪前的正常状态
    expect(codes(a)).toEqual(['head_long']);
  });

  it('纯底噪：判为没有说话声', () => {
    const a = analyze(synth(R, [['n', 3]]), R);
    expect(a.hasVoice).toBe(false);
    expect(codes(a)).toEqual(['no_voice']);
  });

  it('开头的数字零不影响底噪估计', () => {
    const a = analyze(synth(R, [['z', 0.05], ['n', 0.3], ['s', 3], ['n', 0.3]]), R);
    expect(a.noiseFloorDbfs).toBeGreaterThan(-75);
    expect(a.voiceStartSec).toBeCloseTo(0.35, 1);
  });

  it('句中超过 2 秒的停顿被拦截', () => {
    const a = analyze(synth(R, [['n', 0.3], ['s', 2], ['n', 2.5], ['s', 2], ['n', 0.3]]), R);
    expect(codes(a)).toContain('mid_gap');
  });

  it('句中短停顿（<200ms）并入语音，不算静音', () => {
    const a = analyze(synth(R, [['n', 0.3], ['s', 2], ['n', 0.15], ['s', 2], ['n', 0.3]]), R);
    expect(a.segments.length).toBe(1);
    expect(a.midSilenceMs).toBe(0);
  });

  it('句中静音占比超过 50% 被拦截', () => {
    const parts: Part[] = [['n', 0.3]];
    for (let i = 0; i < 4; i++) parts.push(['s', 0.5], ['n', 1.5]);
    parts.push(['s', 0.5], ['n', 0.3]);
    expect(codes(analyze(synth(R, parts), R))).toContain('silence_ratio');
  });

  it('孤立的点屏幕响动不算语音', () => {
    const a = analyze(synth(R, [['n', 0.3], ['s', 3], ['n', 0.3], ['s', 0.03], ['n', 0.2]]), R);
    expect(a.voiceEndSec).toBeCloseTo(3.3, 1);
  });

  it('削波和音量过低给警告', () => {
    const loud = synth(R, [['n', 0.3], ['s', 3], ['n', 0.3]]).map((x) => Math.max(-1, Math.min(1, x * 6)));
    expect(codes(analyze(loud, R))).toContain('clipping');
    const quiet = synth(R, [['n', 0.3], ['s', 3], ['n', 0.3]]).map((x) => x * 0.03);
    expect(codes(analyze(quiet, R))).toContain('too_quiet');
  });
});

// ---------- 完整处理链 ----------

describe('processRecording', () => {
  it('48k 录音：降到 16k，首尾裁到约 300ms，通过', () => {
    const native = synth(48000, [['n', 0.7], ['s', 6], ['n', 0.6]]);
    const r = processRecording(native, 48000);
    expect(r.passed).toBe(true);
    expect(r.final.headSilenceMs).toBeGreaterThan(280);
    expect(r.final.headSilenceMs).toBeLessThan(320);
    expect(r.final.tailSilenceMs).toBeGreaterThan(280);
    expect(r.final.tailSilenceMs).toBeLessThan(320);
    expect(r.final.voiceSec).toBeCloseTo(6, 1);
    const info = readWavInfo(r.wav);
    expect(info).toMatchObject({ sampleRate: 16000, bitsPerSample: 16, channels: 1, isPcm: true });
    expect(info.durationSec).toBeCloseTo(6.6, 1);
  });

  it('裁剪后的 WAV 交给服务端复检，结论一致', () => {
    const r = processRecording(synth(44100, [['n', 0.8], ['s', 12], ['n', 0.7]], 7), 44100);
    const server = analyze(decodeWav(r.wav).samples, 16000);
    expect(server.issues.filter((i) => i.level === 'block')).toEqual([]);
    expect(Math.abs(server.voiceSec - r.final.voiceSec)).toBeLessThan(0.03);
  });

  it('长句（58 秒）裁剪后复检仍然通过', () => {
    const parts: Part[] = [['n', 0.6]];
    for (let i = 0; i < 29; i++) parts.push(['s', 1.7], ['n', 0.3]);
    parts.push(['n', 0.5]);
    const r = processRecording(synth(48000, parts, 3), 48000);
    expect(r.passed).toBe(true);
    const server = analyze(decodeWav(r.wav).samples, 16000);
    expect(server.issues.filter((i) => i.level === 'block')).toEqual([]);
  });

  it('一按开始就说话：开头留白不足，拦截', () => {
    const r = processRecording(synth(48000, [['n', 0.05], ['s', 4], ['n', 0.6]]), 48000);
    expect(r.passed).toBe(false);
    expect(codes(r.final)).toContain('head_short');
  });

  it('话没说完就停止：结尾留白不足，拦截', () => {
    const r = processRecording(synth(48000, [['n', 0.6], ['s', 4]]), 48000);
    expect(r.passed).toBe(false);
    expect(codes(r.final)).toContain('tail_short');
  });

  it('不足 2 秒，拦截', () => {
    const r = processRecording(synth(48000, [['n', 0.6], ['s', 1.5], ['n', 0.6]]), 48000);
    expect(codes(r.final)).toContain('too_short');
  });

  it('60 秒的录音在 Node 里处理足够快', () => {
    const r = processRecording(synth(48000, [['n', 0.6], ['s', 58], ['n', 0.6]]), 48000);
    expect(r.timingsMs.total).toBeLessThan(DEFAULT_QC_CONFIG.maxVoiceSec * 50);
  });

  it("服务端对同一个 WAV 的分析与手机端最终结论逐项相同", () => {
    const r = processRecording(synth(44100, [["n", 0.8], ["s", 12], ["n", 0.7]], 7), 44100);
    const server = analyze(decodeWav(r.wav).samples, 16000);
    expect(server).toEqual(r.final);
  });
});

// ---------- 底噪估计与边界模糊（真机反馈：手机通过、服务端不通过） ----------

describe("底噪估计与录音长短无关", () => {
  it("静音 2 秒和 0.3 秒的同一段录音，估出的底噪相差 < 1.5dB", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const long = synth(16000, [["n", 2], ["s", 8], ["n", 1]], seed);
      const short = synth(16000, [["n", 0.3], ["s", 8], ["n", 0.3]], seed);
      const v = DEFAULT_QC_CONFIG.vad;
      const a = estimateNoiseFloor(frameEnergiesDb(long, 16000, 10), v);
      const b = estimateNoiseFloor(frameEnergiesDb(short, 16000, 10), v);
      expect(Math.abs(a - b), `seed ${seed}`).toBeLessThan(1.5);
      expect(a).toBeGreaterThan(-63);
      expect(a).toBeLessThan(-57);
    }
  });
});

describe("首尾有气声/拖音", () => {
  it("结尾 400ms 轻声拖音（高于底噪 9dB）：手机端与服务端结论一致，且通过", () => {
    // 复现真机录音：最后一个字后面有约 400ms 比底噪高 6～10dB 的气声
    const r = processRecording(synth(48000, [["n", 2], ["s", 7], [aboveNoise(9), 0.4], ["n", 1.5]], 11), 48000);
    const server = analyze(decodeWav(r.wav).samples, 16000);
    expect(server).toEqual(r.final);
    expect(r.passed).toBe(true);
    expect(r.final.tailSilenceMs).toBeGreaterThanOrEqual(100);
    expect(r.final.tailSilenceMs).toBeLessThanOrEqual(500);
  });

  it("裁剪位置兼顾三种口径：宽松口径不切掉轻声，严格口径不超 500ms", () => {
    const r = processRecording(synth(48000, [["n", 1.5], [aboveNoise(9), 0.2], ["s", 5], [aboveNoise(9), 0.3], ["n", 1.2]], 5), 48000);
    const f = r.final;
    const d = f.durationSec;
    expect(f.liberal!.startSec * 1000).toBeGreaterThanOrEqual(100);
    expect((d - f.liberal!.endSec) * 1000).toBeGreaterThanOrEqual(100);
    expect(f.strict!.startSec * 1000).toBeLessThanOrEqual(500);
    expect((d - f.strict!.endSec) * 1000).toBeLessThanOrEqual(500);
    expect(codes(f)).not.toContain("edge_ambiguous");
  });

  it("拖音太长（900ms）无法兼顾时给出警告", () => {
    const r = processRecording(synth(48000, [["n", 1.5], ["s", 5], [aboveNoise(10), 0.9], ["n", 1.2]], 9), 48000);
    expect(codes(r.final)).toContain("edge_ambiguous");
    expect(analyze(decodeWav(r.wav).samples, 16000)).toEqual(r.final);
  });

  it("随机生成 60 条各种底噪、音量、拖音的录音：两端结论全部一致", () => {
    const rnd = rng(2026);
    for (let k = 0; k < 60; k++) {
      const u = () => rnd() + 0.5;
      const loud = 0.03 + u() * 0.4;
      const parts: Part[] = [
        ["n", 0.6 + u() * 1.5],
        [aboveNoise(4 + u() * 12), u() * 0.4],
        [loud, 2.5 + u() * 6],
        [aboveNoise(4 + u() * 12), u() * 0.8],
        ["n", 0.6 + u() * 1.2],
      ];
      const rate = k % 2 ? 48000 : 44100;
      const r = processRecording(synth(rate, parts, k + 100), rate);
      const server = analyze(decodeWav(r.wav).samples, 16000);
      expect(server.issues.some((i) => i.level === "block"), `#${k}`).toBe(!r.passed);
      expect(server.voiceSec).toBe(r.final.voiceSec);
    }
  }, 60_000);
});

// ---------- 小米真机反馈 ----------

describe("开头按键声", () => {
  it("点开始时的按键声（0～0.24s）被切掉，不再误判开头留白不足", () => {
    // 复现：开头 0.24s 一声，安静 1.37s，1.61s 才开口
    const r = processRecording(synth(48000, [[0.05, 0.24], ["n", 1.37], ["s", 6], ["n", 0.6]], 21), 48000);
    expect(r.startArtifactSec).toBeCloseTo(0.24, 1);
    expect(r.passed).toBe(true);
    expect(r.final.headSilenceMs).toBeGreaterThanOrEqual(100);
    expect(r.final.headSilenceMs).toBeLessThanOrEqual(500);
    expect(r.final.voiceSec).toBeCloseTo(6, 1);
    expect(analyze(decodeWav(r.wav).samples, 16000)).toEqual(r.final);
  });

  it("提示亮起前就开口说的话不会被当成按键声切掉", () => {
    // 0.25s 才出声（人的反应时间），说了 0.3s，停 1s 再说
    const r = processRecording(synth(48000, [["n", 0.25], ["s", 0.3], ["n", 1.0], ["s", 5], ["n", 0.6]], 22), 48000);
    expect(r.startArtifactSec).toBeNull();
    expect(r.final.voiceSec).toBeGreaterThan(6.2);
  });

  it("开头的声音之后很快接着说话（间隔 < 0.8s），不切", () => {
    const r = processRecording(synth(48000, [[0.05, 0.2], ["n", 0.5], ["s", 5], ["n", 0.6]], 23), 48000);
    expect(r.startArtifactSec).toBeNull();
    expect(codes(r.final)).toContain("head_short");
  });
});

describe("纯数字静音（麦克风被系统收回）", () => {
  it("整段都是 0：提示麦克风没有声音，而不是“没检测到说话”", () => {
    const a = analyze(new Float32Array(16000 * 3), 16000);
    expect(codes(a)).toEqual(["digital_silence"]);
  });

  it("说到一半出现 200ms 纯零：拦截", () => {
    const a = analyze(synth(16000, [["n", 0.3], ["s", 2], ["z", 0.2], ["s", 2], ["n", 0.3]]), 16000);
    expect(codes(a)).toContain("digital_silence");
    expect(a.longestDigitalSilenceMs).toBeCloseTo(200, 0);
  });

  it("正常录音里零星的 0 样本不受影响", () => {
    const a = analyze(synth(16000, [["n", 0.3], ["s", 3], ["n", 0.3]]), 16000);
    expect(a.longestDigitalSilenceMs).toBeLessThan(1);
  });
});

describe("抢话又急停（整条从头说到尾）", () => {
  it("报开头/结尾留白不足，而不是“没检测到说话”", () => {
    // 真实人声有音节起伏：0.25s 音节 + 0.12s 字间轻声（比音节低约 25dB）交替
    const parts: Part[] = [["n", 0.03]];
    for (let i = 0; i < 6; i++) parts.push(["s", 0.25], [0.02, 0.12]);
    parts.push(["s", 0.2], ["n", 0.02]);
    const a = analyze(synth(16000, parts, 31), 16000);
    expect(a.hasVoice).toBe(true);
    expect(codes(a)).toContain("head_short");
    expect(codes(a)).toContain("tail_short");
    expect(codes(a)).not.toContain("no_voice");
  });
});

describe("刚打开的麦克风：开头纯零 + 淡入", () => {
  it("切掉预热段，按真实环境底噪判断，结尾不再被误判留白不足", () => {
    // 复现小米：273ms 纯零，400ms 内从 -89dB 淡入到环境底噪（约 -46dB），再说话，最后 0.5s 环境声
    const rate = 48000;
    const amb = 0.01; // 约 -45dBFS 的环境底噪
    const zeros = new Float32Array(Math.round(0.273 * rate));
    const fade = synth(rate, [[amb, 0.4]], 41).map((x, i, a) => x * (i / a.length) ** 3);
    const body = synth(rate, [[amb, 0.9], ["s", 5], [amb, 0.55]], 42);
    const native = new Float32Array(zeros.length + fade.length + body.length);
    native.set(fade, zeros.length);
    native.set(body, zeros.length + fade.length);
    const r = processRecording(native, rate);
    expect(r.warmupCutSec).toBeCloseTo(0.673, 2);
    expect(r.passed).toBe(true);
    // 环境底噪降到 16k 后约 -55.6dB；估计值应贴近它，而不是被淡入段拉到 -80dB 以下
    expect(r.final.noiseFloorDbfs).toBeGreaterThan(-58);
    expect(r.final.tailSilenceMs).toBeGreaterThanOrEqual(100);
    expect(r.final.longestDigitalSilenceMs).toBeLessThan(1);
  });

  it("开头没有纯零时不切", () => {
    const r = processRecording(synth(48000, [["n", 0.7], ["s", 4], ["n", 0.6]], 43), 48000);
    expect(r.warmupCutSec).toBe(0);
  });
});

