/**
 * 带限插值重采样（Kaiser 窗 sinc）。
 *
 * 手机浏览器的 AudioContext 一般跑在 44.1k/48k，iOS 不一定接受 16k 的请求，
 * 所以按原生采样率采集，录完再在这里降到 16k。降采样前必须低通滤波，否则 8kHz 以上的成分会混叠回来。
 */

export interface ResampleOptions {
  /** 每侧过零点数，越大过渡带越陡、越慢 */
  zeroCrossings?: number;
  /** 截止频率占目标奈奎斯特频率的比例 */
  rolloff?: number;
  /** Kaiser 窗 beta */
  beta?: number;
}

const TABLE_OVERSAMPLE = 512;

export function resample(input: Float32Array, srcRate: number, dstRate: number, opts: ResampleOptions = {}): Float32Array {
  if (srcRate === dstRate) return input.slice();
  if (srcRate <= 0 || dstRate <= 0) throw new Error('采样率必须为正数');
  const zc = opts.zeroCrossings ?? 16;
  const rolloff = opts.rolloff ?? 0.94;
  const beta = opts.beta ?? 8;

  const ratio = dstRate / srcRate;
  // 截止频率，单位：源采样率下的“周期/样本”×2（即相对源奈奎斯特）
  const fc = Math.min(1, ratio) * rolloff;
  const halfWidth = Math.ceil(zc / fc); // 源样本数
  const outLen = Math.floor(input.length * ratio);
  const out = new Float32Array(outLen);
  const table = buildKernelTable(fc, halfWidth, beta);
  const step = 1 / ratio;

  // 整数倍降采样（如 48k→16k）每个输出点的相位都是 0，直接用整点系数，省掉插值
  const intStep = Number.isInteger(step) ? step : 0;
  if (intStep) {
    const taps = new Float32Array(2 * halfWidth + 1);
    for (let j = -halfWidth; j <= halfWidth; j++) taps[j + halfWidth] = kernelAt(table, Math.abs(j));
    for (let n = 0; n < outLen; n++) {
      const c = n * intStep;
      const lo = Math.max(0, c - halfWidth);
      const hi = Math.min(input.length - 1, c + halfWidth);
      let acc = 0;
      for (let k = lo; k <= hi; k++) acc += input[k] * taps[k - c + halfWidth];
      out[n] = acc;
    }
    return out;
  }

  for (let n = 0; n < outLen; n++) {
    const center = n * step;
    const base = Math.floor(center);
    const lo = Math.max(0, base - halfWidth + 1);
    const hi = Math.min(input.length - 1, base + halfWidth);
    let acc = 0;
    for (let k = lo; k <= hi; k++) {
      const d = Math.abs(center - k);
      if (d < halfWidth) acc += input[k] * kernelAt(table, d);
    }
    out[n] = acc;
  }
  return out;
}

/** 预计算 h(t) = fc·sinc(fc·t)·kaiser(t/halfWidth)，t ∈ [0, halfWidth]，按 TABLE_OVERSAMPLE 过采样。 */
function buildKernelTable(fc: number, halfWidth: number, beta: number): Float32Array {
  const n = halfWidth * TABLE_OVERSAMPLE + 2;
  const table = new Float32Array(n);
  const i0b = besselI0(beta);
  for (let i = 0; i < n; i++) {
    const t = i / TABLE_OVERSAMPLE;
    const x = t / halfWidth;
    const w = x >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - x * x)) / i0b;
    const arg = Math.PI * fc * t;
    const sinc = t === 0 ? 1 : Math.sin(arg) / arg;
    table[i] = fc * sinc * w;
  }
  return table;
}

function kernelAt(table: Float32Array, d: number): number {
  const pos = d * TABLE_OVERSAMPLE;
  const i = Math.floor(pos);
  const frac = pos - i;
  return table[i] + (table[i + 1] - table[i]) * frac;
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const half = x / 2;
  for (let k = 1; k < 50; k++) {
    term *= (half / k) * (half / k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}
