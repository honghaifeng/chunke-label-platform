import { describe, expect, it } from 'vitest';
import { encodeWav16, processRecording } from '@shiyin/shared';
import { checkWav } from '../src/m0';

function speechLike(rate: number, pre: number, speech: number, post: number) {
  let s = 42;
  const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5);
  const out = new Float32Array(Math.round((pre + speech + post) * rate));
  const a = Math.round(pre * rate);
  const b = Math.round((pre + speech) * rate);
  for (let i = 0; i < out.length; i++) out[i] = r() * (i >= a && i < b ? 0.35 : 0.0035);
  return out;
}

describe('服务端复核', () => {
  it('手机端产出的合格 WAV：格式正确、结论一致', () => {
    const p = processRecording(speechLike(48000, 0.7, 8, 0.6), 48000);
    const c = checkWav(p.wav, p.final);
    expect(c.error).toBeNull();
    expect(c.wav).toMatchObject({ sampleRate: 16000, bitsPerSample: 16, channels: 1, isPcm: true });
    expect(c.passed).toBe(true);
    expect(c.mismatches).toEqual([]);
    expect(c.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('44.1k 的 WAV（未经处理直接上传）被判格式不合格', () => {
    const wav = encodeWav16(speechLike(44100, 0.3, 3, 0.3), 44100);
    const p = processRecording(speechLike(48000, 0.7, 3, 0.6), 48000);
    const c = checkWav(wav, p.final);
    expect(c.passed).toBe(false);
    expect(c.mismatches.some((m) => m.includes('采样率 44100'))).toBe(true);
  });

  it('不是 WAV：记录错误，不抛异常', () => {
    const p = processRecording(speechLike(48000, 0.7, 3, 0.6), 48000);
    const c = checkWav(new TextEncoder().encode('not a wav file at all'), p.final);
    expect(c.passed).toBe(false);
    expect(c.error).toMatch(/RIFF/);
  });
});
