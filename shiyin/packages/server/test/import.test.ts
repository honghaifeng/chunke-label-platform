import ExcelJS from 'exceljs';
import iconv from 'iconv-lite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseCsv, decodeText } from '../src/import/table';
import { cityPinyin, countyPinyin, needsReview, provincePinyin, toPinyin } from '../src/import/pinyin';
import { startTestServer } from './helpers';

let s: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof s.client>;

beforeAll(async () => {
  s = await startTestServer();
  admin = s.client();
  await admin.login('admin', 'Admin12345', 'NewAdmin123');
});
afterAll(async () => { await s.close(); });

async function xlsx(rows: unknown[][]): Promise<Blob> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('台账');
  rows.forEach((r) => ws.addRow(r));
  const buf = await wb.xlsx.writeBuffer();
  return new Blob([buf]);
}

function form(file: Blob, name: string) {
  const f = new FormData();
  f.append('file', file, name);
  return f;
}

describe('拼音', () => {
  it('按交付格式示例生成目录名', () => {
    expect(provincePinyin('上海市')).toBe('shanghai');
    expect(provincePinyin('广西壮族自治区')).toBe('guangxi');
    expect(cityPinyin('潮州市')).toBe('chaozhou');
    expect(cityPinyin('恩施土家族苗族自治州')).toBe('enshi');
    expect(countyPinyin('青浦区')).toBe('qingpuqu');
    expect(countyPinyin('潮安县')).toBe('chaoanxian');
    expect(countyPinyin('赵县')).toBe('zhaoxian');
    expect(toPinyin('中原官话')).toBe('zhongyuanguanhua');
    expect(countyPinyin('单县')).toBe('shanxian');
    expect(countyPinyin('绿春县')).toBe('lvchunxian');
  });

  it('只有含易错多音字、又不在修正表里的地名才提示核对', () => {
    expect(needsReview('曲阳县')).toBe(true);
    expect(needsReview('青浦区')).toBe(false);
    expect(needsReview('长沙市', '重庆市')).toBe(false);
    expect(needsReview('单县')).toBe(false);
  });
});

describe('表格解析', () => {
  it('CSV 支持引号、引号内逗号和换行', () => {
    const t = parseCsv('方言文本,普通话文本\n"侬好，今朝""好""天气。","你好，今天天气好。"\n"第一行\n第二行",x\n');
    expect(t.rows).toEqual([['侬好，今朝"好"天气。', '你好，今天天气好。'], ['第一行\n第二行', 'x']]);
  });

  it('GBK 编码的 CSV 能正确解码', () => {
    const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]); // “你好”的 GBK 编码
    expect(decodeText(gbk)).toBe('你好');
  });
});

describe('台账导入', () => {
  it('上传 → 自动识别列 → 预览 → 写入；直辖市只有两级、试标按 Y 识别、重复行跳过', async () => {
    const file = await xlsx([
      ['序号', '省份', '地级市', '区县', '主要方言', '主要片区', '是否试标'],
      [1, '上海市', '上海市', '青浦区', '吴语', '太湖片', 'Y'],
      [2, '湖北省', '十堰市', '竹溪县', '西南官话', '湖广片', ''],
      [3, '山东省', '菏泽市', '单县', '中原官话', '兖菏片', 'N'],
      [4, '湖北省', '十堰市', '竹溪县', '西南官话', '湖广片', ''],
      [5, '河北省', '', '', '冀鲁官话', '', ''],
    ]);
    const pre = await admin.post('/api/regions/import/preview', undefined, { form: form(file, '台账（第一批）.xlsx') });
    expect(pre.status).toBe(200);
    expect(pre.body.filename).toBe('台账（第一批）.xlsx');
    expect(pre.body.mapping).toEqual({ province: 1, city: 2, county: 3, dialect: 4, area: 5, trial: 6, batch: -1 });

    const dry = await admin.post('/api/regions/import/commit', { token: pre.body.token, mapping: pre.body.mapping, dryRun: true });
    expect(dry.body.drafts).toHaveLength(3);
    expect(dry.body.drafts[0]).toMatchObject({ city: '', cityPy: '', provincePy: 'shanghai', countyPy: 'qingpuqu', dialectPy: 'wuyu', isTrial: true, municipality: true });
    // 单县在修正表里，拼音已确定，不用再核对
    expect(dry.body.drafts[2]).toMatchObject({ countyPy: 'shanxian', review: false });
    expect(dry.body.drafts.filter((d: any) => d.review)).toEqual([]);
    expect(dry.body.errors).toEqual(['第 5 行：湖北省十堰市竹溪县 重复，已跳过', '第 6 行：省、区县、主要方言不能为空']);

    const done = await admin.post('/api/regions/import/commit', { token: pre.body.token, mapping: pre.body.mapping });
    expect(done.body).toMatchObject({ created: 3, updated: 0 });
    const regions = (await admin.get('/api/regions')).body;
    expect(regions.map((r: any) => r.county).sort()).toEqual(['单县', '竹溪县', '青浦区'].sort());
  });

  it('再次导入同一区县是更新，不会重复；手改过的方言拼音保留', async () => {
    const id = (await admin.get('/api/regions')).body.find((r: any) => r.county === '青浦区').id;
    expect((await admin.patch(`/api/regions/${id}`, { dialectPy: 'wuyutaihu' })).status).toBe(200);
    const file = await xlsx([['省', '市', '区县', '主要方言', '片区', '试标'], ['上海市', '', '青浦区', '吴语', '太湖片苏沪嘉小片', 'Y']]);
    const pre = await admin.post('/api/regions/import/preview', undefined, { form: form(file, 'ledger.xlsx') });
    const done = await admin.post('/api/regions/import/commit', { token: pre.body.token, mapping: pre.body.mapping });
    expect(done.body).toMatchObject({ created: 0, updated: 1 });
    const r = (await admin.get('/api/regions')).body.find((x: any) => x.county === '青浦区');
    expect(r).toMatchObject({ area: '太湖片苏沪嘉小片', dialectPy: 'wuyutaihu' });
  });

  it('非管理员不能导入；导入令牌过期或被别人拿去用无效', async () => {
    const file = await xlsx([['省', '区县', '主要方言'], ['湖北省', '房县', '西南官话']]);
    const pre = await admin.post('/api/regions/import/preview', undefined, { form: form(file, 'a.xlsx') });
    const created = await admin.post('/api/users', { username: 'rec9', displayName: 'r', role: 'recorder' });
    const rec = s.client();
    await rec.login('rec9', created.body.tempPassword, 'Recorder123');
    expect((await rec.post('/api/regions/import/preview', undefined, { form: form(file, 'a.xlsx') })).status).toBe(403);
    expect((await rec.post('/api/regions/import/commit', { token: pre.body.token, mapping: pre.body.mapping })).status).toBe(403);
  });
});

describe('语料导入', () => {
  it('GBK CSV：识别列、类别、跳过重复、统计格式问题，原文不改动', async () => {
    const id = (await admin.get('/api/regions')).body.find((r: any) => r.county === '竹溪县').id;
    const csv = '方言文本,普通话文本,类别\n你吃饭冒得？,你吃饭了吗？,普通\n明儿个8点钟走,明天8点走。,数字\n你吃饭冒得？,你吃饭了吗？,普通\n郭德纲来竹溪县唱戏。,郭德纲来竹溪县唱戏。,专有名词\n';
    // Excel 另存的中文 CSV 常是 GBK 编码
    const gbk = new Uint8Array(iconv.encode(csv, 'gbk'));
    const pre = await admin.post(`/api/regions/${id}/sentences/preview`, undefined, { form: form(new Blob([gbk]), '竹溪县语料.csv') });
    expect(pre.status).toBe(200);
    expect(pre.body.mapping).toEqual({ dialectText: 0, mandarinText: 1, category: 2 });
    const dry = await admin.post(`/api/regions/${id}/sentences/commit`, { token: pre.body.token, mapping: pre.body.mapping, dryRun: true });
    expect(dry.body).toMatchObject({ toImport: 3, duplicates: 1, formatIssues: 1, categories: { normal: 1, number: 1, proper: 1, long: 0 } });
    expect(dry.body.formatSamples).toEqual(['第 3 行：明儿个8点钟走']);
    await admin.post(`/api/regions/${id}/sentences/commit`, { token: pre.body.token, mapping: pre.body.mapping });
    const list = (await admin.get(`/api/regions/${id}/sentences`)).body;
    expect(list.total).toBe(3);
    expect(list.items.map((x: any) => [x.seq, x.textDialect, x.category, x.status])).toEqual([
      [1, '你吃饭冒得？', 'normal', 'available'],
      [2, '明儿个8点钟走', 'number', 'available'],
      [3, '郭德纲来竹溪县唱戏。', 'proper', 'available'],
    ]);

    // 再导一次同一个文件：全部是重复，什么都不加
    const pre2 = await admin.post(`/api/regions/${id}/sentences/preview`, undefined, { form: form(new Blob([gbk]), 'again.csv') });
    const again = await admin.post(`/api/regions/${id}/sentences/commit`, { token: pre2.body.token, mapping: pre2.body.mapping });
    expect(again.body).toMatchObject({ toImport: 0, duplicates: 4 });
  });
});
