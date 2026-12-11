/** 发音人结构：年龄段划分、甲方占比要求（上下浮动 20% 按目标值算）、单一性别不超过 70% */
import { describe, expect, it } from 'vitest';
import { addDemo, ageGroupOf, demoCheck, emptyDemo, sumDemo } from '@shiyin/shared';

describe('发音人结构', () => {
  it('年龄段：60 岁以上老年、40～59 中年、20～39 青年；没填算未知', () => {
    expect([ageGroupOf(20), ageGroupOf(39), ageGroupOf(40), ageGroupOf(59), ageGroupOf(60), ageGroupOf(85), ageGroupOf(null)]).toEqual(['young', 'young', 'mid', 'mid', 'old', 'old', null]);
  });

  it('按时长算占比，对照 32%～48% / 24%～36% / 24%～36%、单一性别 ≤ 70%', () => {
    const d = emptyDemo();
    addDemo(d, { age: 65, gender: 'female' }, 40);
    addDemo(d, { age: 50, gender: 'male' }, 30);
    addDemo(d, { age: 30, gender: 'female' }, 30);
    addDemo(d, { age: null, gender: null }, 50); // 没填的不进分母
    const k = demoCheck(d);
    expect(k.ok).toBe(true);
    expect(k.ages.map((a) => Math.round(a.share * 100))).toEqual([40, 30, 30]);
    expect(k.gender.femaleShare).toBeCloseTo(0.7, 6); // 正好 70% 算达标
    expect(d.ageUnknown).toBe(50);

    const bad = emptyDemo();
    addDemo(bad, { age: 70, gender: 'female' }, 50); // 老年 50% > 48%
    addDemo(bad, { age: 45, gender: 'female' }, 25);
    addDemo(bad, { age: 25, gender: 'male' }, 25);
    const kb = demoCheck(bad);
    expect(kb.ok).toBe(false);
    expect(kb.ages.find((a) => a.key === 'old')!.ok).toBe(false);
    expect(kb.gender.ok).toBe(false); // 女 75%
    expect(kb.off).toBeCloseTo(0.02 + 0.05, 6);

    expect(demoCheck(emptyDemo()).ok).toBe(true); // 没数据不报
    expect(sumDemo([d, bad, undefined]).old).toBe(90);
  });
});
