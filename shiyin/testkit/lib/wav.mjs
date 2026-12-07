/**
 * 造测试录音（16kHz / 16bit / 单声道 WAV，和网页录音上传的格式一致）。
 * 不同 kind 对应不同的机检结果，见 KINDS。同一个 seed 生成的文件完全一样；不同 seed 内容不同（服务端按音频哈希判重）。
 */
export const RATE = 16000;

/** 每种录音预期的机检结果：pass=通过；block=不通过（forceable=能否强制提交）；warn=通过但有提醒 */
export const KINDS = {
  good: { label: '正常录音（约 4 秒）', expect: 'pass', codes: [] },
  long: { label: '正常长句（约 12 秒）', expect: 'pass', codes: [] },
  clip: { label: '声音过大削波', expect: 'pass', codes: ['clipping'] },
  noisy: { label: '背景吵、信噪比低', expect: 'pass', codes: ['low_snr'] },
  short: { label: '有效时长不足 2 秒', expect: 'block', forceable: true, codes: ['too_short'] },
  headlong: { label: '开头静音 1 秒', expect: 'block', forceable: true, codes: ['head_long'] },
  tailshort: { label: '说完立刻停止（结尾留白太短）', expect: 'block', forceable: true, codes: ['tail_short'] },
  midgap: { label: '句中停顿 2.5 秒', expect: 'block', forceable: true, codes: ['mid_gap'] },
  silence: { label: '没有说话声', expect: 'block', forceable: false, codes: ['no_voice'] },
  digital: { label: '麦克风被收回（全零）', expect: 'block', forceable: false, codes: ['digital_silence'] },
};

function rng(seed) {
  let x = (seed >>> 0) || 1;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * 2; // [-1, 1)
}

/** 按段拼接：[秒数, 幅度]；幅度 0 表示数字静音（全零） */
function synth(parts, seed, floor = 0.003) {
  const r = rng(seed);
  const total = parts.reduce((a, [sec]) => a + Math.round(sec * RATE), 0);
  const out = new Float32Array(total);
  let i = 0;
  for (const [sec, amp] of parts) {
    const n = Math.round(sec * RATE);
    for (let k = 0; k < n; k++, i++) {
      if (amp === 0) { out[i] = 0; continue; }
      if (amp <= floor) { out[i] = r() * floor; continue; }
      // 像说话：每 0.25 秒一个“音节”，包络在 0.55~1 之间起伏，不会掉到底噪
      const env = 0.55 + 0.45 * Math.abs(Math.sin((Math.PI * k) / (0.25 * RATE)));
      out[i] = Math.max(-1, Math.min(1, r() * amp * env + r() * floor));
    }
  }
  return out;
}

export function samplesFor(kind, seed = 1) {
  const F = 0.003; // 底噪
  switch (kind) {
    case 'good': return synth([[0.3, F], [4, 0.35], [0.3, F]], seed);
    case 'long': return synth([[0.3, F], [12, 0.35], [0.3, F]], seed);
    case 'clip': return synth([[0.3, F], [4, 1.8], [0.3, F]], seed);
    case 'noisy': return synth([[0.3, 0.03], [4, 0.25], [0.3, 0.03]], seed, 0.03);
    case 'short': return synth([[0.3, F], [1.2, 0.35], [0.3, F]], seed);
    case 'headlong': return synth([[1.0, F], [4, 0.35], [0.3, F]], seed);
    case 'tailshort': return synth([[0.3, F], [4, 0.35], [0.03, F]], seed);
    case 'midgap': return synth([[0.3, F], [2, 0.35], [2.5, F], [2, 0.35], [0.3, F]], seed);
    case 'silence': return synth([[4, F]], seed);
    case 'digital': return synth([[0.3, F], [1, 0], [0.3, F]], seed);
    default: throw new Error(`未知的录音类型：${kind}（可选：${Object.keys(KINDS).join(' ')}）`);
  }
}

export function encodeWav(samples, rate = RATE) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
  return new Uint8Array(buf);
}

export const wavFor = (kind, seed = 1) => encodeWav(samplesFor(kind, seed));

/**
 * 给 Chrome 假麦克风用（--use-file-for-fake-audio-capture，文件会循环播放）：
 * 安静 4 秒、说 2.5～3.5 秒，循环（约 42 秒一圈）。点“开始录音”后等“请说话”亮起，等一段声音结束、安静 1 秒左右再点“停止”，大多能过机检。
 */
export function fakeMicSamples(seed = 7) {
  const F = 0.003;
  const parts = [];
  for (let i = 0; i < 6; i++) parts.push([4, F], [2.5 + (i % 3) * 0.5, 0.35]);
  return synth(parts, seed);
}
