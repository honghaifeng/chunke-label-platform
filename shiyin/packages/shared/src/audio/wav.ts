/**
 * WAV（RIFF / PCM）编解码。前端用它封装录音，服务端用它复核上传的文件。
 */

export interface WavInfo {
  /** 1 = PCM；0xFFFE = WAVE_FORMAT_EXTENSIBLE（子格式为 PCM 时 isPcm 为 true） */
  formatTag: number;
  isPcm: boolean;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  /** data 块的字节数 */
  dataBytes: number;
  /** 采样帧数（每声道样本数） */
  frames: number;
  durationSec: number;
}

export interface DecodedWav extends WavInfo {
  /** 第一声道的样本，归一化到 [-1, 1) */
  samples: Float32Array;
}

export class WavError extends Error {}

const PCM_SUBFORMAT_GUID_TAIL = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];

/** 把单声道浮点样本封装成 16 位 PCM WAV。 */
export function encodeWav16(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const buf = new Uint8Array(44 + dataBytes);
  const view = new DataView(buf.buffer);
  writeAscii(buf, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(buf, 8, 'WAVE');
  writeAscii(buf, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(buf, 36, 'data');
  view.setUint32(40, dataBytes, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    view.setInt16(off, v, true);
    off += 2;
  }
  return buf;
}

/** 只读头部信息，不解码样本。 */
export function readWavInfo(bytes: Uint8Array): WavInfo & { dataOffset: number } {
  if (bytes.length < 12) throw new WavError('文件太短，不是有效的 WAV');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') {
    throw new WavError('不是 RIFF/WAVE 文件');
  }
  let pos = 12;
  let fmt: Omit<WavInfo, 'dataBytes' | 'frames' | 'durationSec'> | null = null;
  while (pos + 8 <= bytes.length) {
    const id = readAscii(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === 'fmt ') {
      if (size < 16) throw new WavError('fmt 块长度异常');
      const formatTag = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      let isPcm = formatTag === 1;
      if (formatTag === 0xfffe && size >= 40) {
        const sub = view.getUint16(body + 24, true);
        const tailOk = PCM_SUBFORMAT_GUID_TAIL.every((b, i) => bytes[body + 26 + i] === b);
        isPcm = sub === 1 && tailOk;
      }
      fmt = { formatTag, isPcm, channels, sampleRate, bitsPerSample };
    } else if (id === 'data') {
      if (!fmt) throw new WavError('data 块出现在 fmt 块之前');
      const dataBytes = Math.min(size, bytes.length - body);
      const blockAlign = fmt.channels * (fmt.bitsPerSample / 8);
      const frames = blockAlign > 0 ? Math.floor(dataBytes / blockAlign) : 0;
      return {
        ...fmt,
        dataBytes,
        frames,
        durationSec: fmt.sampleRate > 0 ? frames / fmt.sampleRate : 0,
        dataOffset: body,
      };
    }
    pos = body + size + (size % 2); // RIFF 块按偶数字节对齐
  }
  throw new WavError(fmt ? '缺少 data 块' : '缺少 fmt 块');
}

/** 解码 PCM WAV（16/24/32 位整型），返回第一声道。 */
export function decodeWav(bytes: Uint8Array): DecodedWav {
  const info = readWavInfo(bytes);
  if (!info.isPcm) throw new WavError(`不是 PCM 编码（formatTag=${info.formatTag}）`);
  const bps = info.bitsPerSample;
  if (bps !== 16 && bps !== 24 && bps !== 32) throw new WavError(`不支持的位深 ${bps}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bytesPer = bps / 8;
  const stride = bytesPer * info.channels;
  const samples = new Float32Array(info.frames);
  let off = info.dataOffset;
  for (let i = 0; i < info.frames; i++, off += stride) {
    if (bps === 16) samples[i] = view.getInt16(off, true) / 32768;
    else if (bps === 24) {
      const v = (view.getUint8(off) | (view.getUint8(off + 1) << 8) | (view.getInt8(off + 2) << 16));
      samples[i] = v / 8388608;
    } else samples[i] = view.getInt32(off, true) / 2147483648;
  }
  const { dataOffset: _ignored, ...rest } = info;
  return { ...rest, samples };
}

function writeAscii(buf: Uint8Array, off: number, s: string) {
  for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
}

function readAscii(buf: Uint8Array, off: number, len: number) {
  let s = '';
  for (let i = 0; i < len && off + i < buf.length; i++) s += String.fromCharCode(buf[off + i]);
  return s;
}
