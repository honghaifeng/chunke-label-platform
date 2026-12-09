/**
 * 审核中标记：审核页心跳记下谁在审哪个包，别人心跳时能看到；离开后消失；超时自动消失；一个人只算在一个包上。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { presenceOf, resetPresence, touchPresence } from '../src/reviewPresence';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;

beforeAll(async () => {
  s = await startTestServer();
});
afterAll(async () => { await s.close(); });

describe('审核中标记', () => {
  it('心跳、看到别人、离开', async () => {
    resetPresence();
    const admin = s.client();
    await admin.login('admin', 'Admin12345', 'NewAdmin123');
    // 再建一个质检账号
    const r = await admin.post('/api/users', { username: 'qc1', displayName: '质检甲', role: 'qc' });
    expect([200, 201]).toContain(r.status);
    const qc = s.client();
    await qc.login('qc1', r.body.tempPassword, 'Qc123456780');

    expect((await admin.post('/api/review/packages/7/presence', {})).body.others).toEqual([]);
    const seen = (await qc.post('/api/review/packages/7/presence', {})).body.others;
    expect(seen.map((o: { name: string }) => o.name)).toHaveLength(1);
    expect(presenceOf([7]).get(7)!.map((v) => v.name)).toContain('质检甲');

    // 管理员打开另一个包：从 7 号包上去掉
    await admin.post('/api/review/packages/8/presence', {});
    expect(presenceOf([7]).get(7)!.map((v) => v.name)).toEqual(['质检甲']);

    // 离开
    await qc.post('/api/review/packages/7/presence', { leave: true });
    expect(presenceOf([7]).has(7)).toBe(false);

    // 没登录不行
    expect((await s.client().post('/api/review/packages/7/presence', {})).status).toBe(401);
  });

  it('超过 75 秒没心跳算离开', () => {
    resetPresence();
    vi.useFakeTimers();
    try {
      touchPresence(1, 100, '甲');
      vi.advanceTimersByTime(60_000);
      expect(touchPresence(1, 101, '乙').map((v) => v.name)).toEqual(['甲']);
      vi.advanceTimersByTime(20_000);
      expect(presenceOf([1]).get(1)!.map((v) => v.name)).toEqual(['乙']);
    } finally {
      vi.useRealTimers();
    }
  });
});
