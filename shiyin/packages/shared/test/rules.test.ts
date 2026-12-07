import { describe, expect, it } from 'vitest';
import {
  ageBand,
  checkDistribution,
  CONSENT_VERSION,
  hasTextErrors,
  lintTranscript,
  normalizeTranscript,
  speakerProblems,
  type SpeakerInput,
} from '../src';

const codes = (t: string) => lintTranscript(t).map((i) => i.code);

describe('转写文本规范', () => {
  it('合规文本没有错误（含甲方示例）', () => {
    for (const t of [
      '老张的公司正在招人看呢。',
      '会议时间：2024年11月15日14点30分，地点：7号楼305室。',
      '客服电话400-810-1234，邮箱service@163.com。',
      '百米纪录9.58秒，跳远成绩8.95米。',
      '我是名字是Mary Wang。',
      '最近在读《红楼梦》。',
      '杜甫诗云：“两个黄鹂鸣翠柳，一行白鹭上青天。”',
      '使用ChatGPT工具，晚上看NBA。',
      '最高气温35℃，降水概率60%。',
      '你几点回家？',
    ]) {
      expect(lintTranscript(t).filter((i) => i.level === 'error'), t).toEqual([]);
    }
  });

  it('半角标点、句尾无标点、连用标点、多余空格都报错', () => {
    expect(codes('你好,今天天气不错.')).toEqual(['half_punct', 'half_punct', 'no_end_punct']);
    expect(codes('今天天气不错')).toContain('no_end_punct');
    expect(codes('今天天气不错，。')).toContain('double_punct');
    expect(codes('今天 天气不错。')).toContain('space');
    expect(codes(' 今天天气不错。')).toContain('edge_space');
    expect(codes('你好吗?')).toContain('half_punct');
  });

  it('数字之间的冒号和点、英文单词间空格不算错', () => {
    expect(hasTextErrors(lintTranscript('末班车23:45发车。'))).toBe(false);
    expect(hasTextErrors(lintTranscript('我说hello你说hi。'))).toBe(false);
  });

  it('整句纯语气词判无效；空文本报错；表情报错', () => {
    expect(codes('嗯嗯啊。')).toContain('filler_only');
    expect(codes('')).toEqual(['empty']);
    expect(codes('好的😀。')).toContain('illegal_char');
  });

  it('一键修正：半角转全角、去掉汉字间空格，数字里的冒号和点保留', () => {
    expect(normalizeTranscript(' 你好,今天 23:45 走? 价格9.5元. ')).toBe('你好，今天23:45走？价格9.5元。');
    expect(hasTextErrors(lintTranscript(normalizeTranscript('你好,今天 天气不错.')))).toBe(false);
    expect(normalizeTranscript('明儿个8点钟走')).toBe('明儿个8点钟走。');
    expect(normalizeTranscript('你去哪儿？')).toBe('你去哪儿？');
  });
});

describe('发音人建档', () => {
  const region = { province: '湖北省', city: '十堰市', county: '竹溪县' };
  const ok: SpeakerInput = {
    nameAbbr: 'ZXM', gender: 'female', age: 62, occupation: '退休人员',
    nativeProvince: '湖北省', nativeCity: '十堰市', nativeCounty: '竹溪县', residence: '竹溪县城关镇',
    longTermLocal: true, parentsLocal: true, preschoolDialect: true, otherDialects: false, literate: true, consent: true,
  };

  it('符合条件的可以建档', () => {
    expect(speakerProblems(ok, region)).toEqual([]);
    expect(CONSENT_VERSION).toBeTruthy();
  });

  it('籍贯写成简称也认（竹溪 / 湖北）', () => {
    expect(speakerProblems({ ...ok, nativeProvince: '湖北', nativeCounty: '竹溪' }, region)).toEqual([]);
  });

  it('不符合要求的逐条拦截', () => {
    const p = speakerProblems({ ...ok, age: 18, nativeCounty: '房县', parentsLocal: false, otherDialects: true, literate: false, consent: false }, region);
    expect(p).toEqual([
      '不收 20 岁以下的发音人',
      '籍贯须为本区县（湖北省十堰市竹溪县）',
      '父母须为本地人（外地迁居的不收）',
      '会说其他地方方言的不收（容易受干扰）',
      '须识字（要看着文本录音）',
      '须阅读并同意知情同意书',
    ]);
  });

  it('年龄没填（空、0）提示填写，不误报成“不收 20 岁以下”', () => {
    for (const age of [0, Number.NaN, -1, 111]) expect(speakerProblems({ ...ok, age }, region)[0]).toBe('请填写正确的年龄');
    expect(speakerProblems({ ...ok, age: 19 }, region)[0]).toBe('不收 20 岁以下的发音人');
  });

  it('年龄段边界：39 青年，40 中年，59 中年，60 老年', () => {
    expect([19, 20, 39, 40, 59, 60, 85].map(ageBand)).toEqual([null, 'young', 'young', 'middle', 'middle', 'old', 'old']);
  });

  it('年龄性别分布：±20 个百分点、单一性别 ≤70%', () => {
    expect(checkDistribution({ old: 4, middle: 3, young: 3, male: 5, female: 5 }).ok).toBe(true);
    // 老年 10%（下限 20%），男性 80%
    const bad = checkDistribution({ old: 1, middle: 4, young: 5, male: 8, female: 2 });
    expect(bad.ok).toBe(false);
    expect(bad.hints).toEqual(['老年（60+）偏少，请优先找这个年龄段', '男性偏多，请优先找女性']);
    // 恰好在边界上：老年 20%、男性 70%
    expect(checkDistribution({ old: 2, middle: 4, young: 4, male: 7, female: 3 }).ok).toBe(true);
  });
});
