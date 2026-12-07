import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;
let batchId = 0;

function countyJsonl(p: string, c: string, k: string, n: number, prefix: string) {
  return Array.from({ length: n }, (_, i) => JSON.stringify({
    audio_id: '', audio_path: '', duration: null,
    segments: [{
      segment_id: null, raw_transcript: `${prefix}第${i + 1}句方言。`, transcript: `${prefix}第${i + 1}句方言。`, standardized_text: `${prefix}第${i + 1}句普通话。`,
      extra_info: { language: '西南官话', area: '', 省级: p, 地级: c, '区/县级': k },
    }],
  })).join('\n') + '\n';
}

const detail = async () => (await admin.get(`/api/batches/${batchId}`)).body;
const shape = (d: any) => d.packages.map((p: any) => [p.county, p.seq, p.size]);
const pkgItems = async (pid: number) => (await admin.get(`/api/batches/packages/${pid}`)).body.items as Array<{ id: number; textDialect: string }>;

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
  const f = new FormData();
  const files: Array<[string, string]> = [
    ['demo/shiyan/zhuxixian/hubei_shiyan_zhuxixian_metadata.jsonl', countyJsonl('湖北省', '十堰市', '竹溪县', 20, '竹溪')],
    ['demo/yichang/yidushi/hubei_yichang_yidushi_metadata.jsonl', countyJsonl('湖北省', '宜昌市', '宜都市', 5, '宜都')],
  ];
  for (const [p, c] of files) f.append('files', new Blob([c]), p.split('/').pop());
  f.append('paths', JSON.stringify(files.map((x) => x[0])));
  const pre = await admin.post('/api/batches/import/preview', undefined, { form: f });
  const done = await admin.post('/api/batches/import/commit', { token: pre.body.token, name: 'demo', phase: '试录', packageSize: 20 });
  batchId = done.body.id;
});
afterAll(async () => { await s.close(); });

describe('管理员手动调整任务包', () => {
  it('20 句一个包，按每包 10 句拆成 2 个', async () => {
    expect(shape(await detail())).toEqual([['竹溪县', 1, 20], ['宜都市', 1, 5]]);
    const zx = (await detail()).packages[0].id;
    const r = await admin.post(`/api/batches/packages/${zx}/split`, { size: 10 });
    expect(r.body).toEqual({ created: 1 });
    const d = await detail();
    expect(shape(d)).toEqual([['竹溪县', 1, 10], ['竹溪县', 2, 10], ['宜都市', 1, 5]]);
    expect((await pkgItems(d.packages[0].id)).map((i) => i.textDialect)[9]).toBe('竹溪第10句方言。');
    expect((await pkgItems(d.packages[1].id)).map((i) => i.textDialect)[0]).toBe('竹溪第11句方言。');
    expect((await admin.post(`/api/batches/packages/${d.packages[0].id}/split`, { size: 10 })).status).toBe(400);
  });

  it('移出句子到未分包，再用它们新建任务包', async () => {
    let d = await detail();
    const p2 = d.packages[1].id;
    const pick = (await pkgItems(p2)).slice(0, 3).map((i) => i.id);
    expect((await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: pick, to: null })).body).toEqual({ packageId: null });
    d = await detail();
    expect(shape(d)).toEqual([['竹溪县', 1, 10], ['竹溪县', 2, 7], ['宜都市', 1, 5]]);
    expect(d.unassigned.map((x: any) => x.textDialect)).toEqual(['竹溪第11句方言。', '竹溪第12句方言。', '竹溪第13句方言。']);
    const r = await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: pick, to: 'new' });
    expect(r.status).toBe(200);
    d = await detail();
    expect(shape(d)).toEqual([['竹溪县', 1, 10], ['竹溪县', 2, 7], ['竹溪县', 3, 3], ['宜都市', 1, 5]]);
    expect(d.unassigned).toEqual([]);
    expect(d.packages[2].id).toBe(r.body.packageId);
  });

  it('不能跨区县移动；包移空了自动删除', async () => {
    let d = await detail();
    const [p1, , p3, yd] = d.packages.map((p: any) => p.id);
    const zx3 = (await pkgItems(p3)).map((i) => i.id);
    expect((await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: zx3, to: yd })).status).toBe(400);
    const mixed = [zx3[0], (await pkgItems(yd))[0].id];
    expect((await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: mixed, to: null })).status).toBe(400);
    expect((await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: zx3, to: p1 })).status).toBe(200);
    d = await detail();
    expect(shape(d)).toEqual([['竹溪县', 1, 13], ['竹溪县', 2, 7], ['宜都市', 1, 5]]);
  });

  it('删除任务包：句子回到未分包', async () => {
    let d = await detail();
    expect((await admin.del(`/api/batches/packages/${d.packages[1].id}`)).body).toEqual({ ok: true });
    d = await detail();
    expect(shape(d)).toEqual([['竹溪县', 1, 13], ['宜都市', 1, 5]]);
    expect(d.unassigned).toHaveLength(7);
  });

  it('已被领取的包不能动', async () => {
    const d = await detail();
    const p1 = d.packages[0].id;
    await s.db.query(`update sy_packages set status = 'claimed' where id = $1`, [p1]);
    const one = (await pkgItems(p1))[0].id;
    expect((await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: [one], to: null })).status).toBe(409);
    expect((await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: d.unassigned.map((x: any) => x.id), to: p1 })).status).toBe(409);
    expect((await admin.post(`/api/batches/packages/${p1}/split`, { size: 5 })).status).toBe(409);
    expect((await admin.del(`/api/batches/packages/${p1}`)).status).toBe(409);
    await s.db.query(`update sy_packages set status = 'open' where id = $1`, [p1]);
  });
});

describe('拆分 / 新建出来的包的发布状态', () => {
  it('已发布的包拆分出来的新包也已发布；用未分包的句子新建的包默认未发布', async () => {
    let d = await detail();
    const p1 = d.packages[0];
    await admin.post(`/api/batches/${batchId}/packages/publish`, { ids: [p1.id] });
    await admin.post(`/api/batches/packages/${p1.id}/split`, { size: 10 });
    d = await detail();
    expect(d.packages.filter((p: any) => p.county === '竹溪县').map((p: any) => [p.size, p.published])).toEqual([[10, true], [3, true]]);
    const r = await admin.post(`/api/batches/${batchId}/sentences/move`, { sentenceIds: d.unassigned.map((x: any) => x.id), to: 'new' });
    d = await detail();
    expect(d.packages.find((p: any) => p.id === r.body.packageId).published).toBe(false);
  });
});
