import { describe, expect, it } from 'vitest';
import { analyze, decodeWav } from '@shiyin/shared';
import { fakeMicSamples, KINDS, wavFor } from '../../../testkit/lib/wav.mjs';

/** 黑盒测试用的模拟录音：每种类型的机检结果要和 testkit 文档里写的一致 */
describe('testkit 模拟录音', () => {
  for (const [kind, k] of Object.entries(KINDS)) {
    it(`${kind}：${k.label}`, () => {
      const w = decodeWav(wavFor(kind, 123));
      expect([w.sampleRate, w.bitsPerSample, w.channels]).toEqual([16000, 16, 1]);
      const a = analyze(w.samples, w.sampleRate);
      const blocks = a.issues.filter((i) => i.level === 'block').map((i) => i.code);
      const codes = a.issues.map((i) => i.code);
      if (k.expect === 'pass') expect(blocks).toEqual([]);
      else expect(blocks.length).toBeGreaterThan(0);
      for (const c of k.codes) expect(codes).toContain(c);
      const unusable = codes.includes('no_voice') || codes.includes('digital_silence');
      if (k.expect === 'block') expect(unusable).toBe(!k.forceable);
    });
  }
  it('不同 seed 内容不同（服务端按哈希判重）', () => {
    expect(Buffer.from(wavFor('good', 1)).equals(Buffer.from(wavFor('good', 2)))).toBe(false);
    expect(fakeMicSamples().length).toBe(16000 * 42);
  });
});
