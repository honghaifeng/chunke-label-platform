import { existsSync, readFileSync } from 'node:fs';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { entriesForRegion, formatCounty, hintsFor, parseCounties, parseCounty, type OrthoEntry } from '../src/orthography';
import { dialectFromFilename, guessOrthoColumns } from '../src/routes/orthography';
import { startTestServer } from './helpers';

const REAL_FILE = 'C:\\Users\\孔\\AppData\\Local\\Temp\\zzb\\zzb.xlsx';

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
  const ws = wb.addWorksheet('Sheet1');
  rows.forEach((r) => ws.addRow(r));
  return new Blob([await wb.xlsx.writeBuffer()]);
}

function form(file: Blob, name: string) {
  const f = new FormData();
  f.append('file', file, name);
  return f;
}

/** 建一个账号并登录（改完初始密码），返回客户端 */
async function account(username: string, role: 'recorder' | 'qc', canReview = false) {
  const c = await admin.post('/api/users', { username, displayName: username, role });
  expect(c.status).toBe(200);
  if (canReview) await s.db.query('update sy_user_profiles set can_review = 1 where id = $1', [c.body.id]);
  const cl = s.client();
  await cl.login(username, c.body.tempPassword, 'Passw0rd123');
  return cl;
}

async function importFile(file: Blob, name: string, mode: 'replace' | 'append', dialect?: string) {
  const pre = await admin.post('/api/orthography/import/preview', undefined, { form: form(file, name) });
  expect(pre.status).toBe(200);
  const commit = await admin.post('/api/orthography/import/commit', { token: pre.body.token, dialect: dialect ?? pre.body.dialect, mode });
  expect(commit.status).toBe(200);
  return { pre: pre.body, commit: commit.body };
}

describe('区县规范化', () => {
  it('处理甲方各种写法', () => {
    expect(parseCounty('湖北省-恩施土家族苗族自治州-巴东县')).toEqual({ province: '湖北省', city: '恩施土家族苗族自治州', county: '巴东县' });
    expect(parseCounty('云南-昆明市-呈贡区')).toEqual({ province: '云南省', city: '昆明市', county: '呈贡区' });
    expect(parseCounty('贵州-贵阳市-白云区')).toEqual({ province: '贵州省', city: '贵阳市', county: '白云区' });
    expect(parseCounty('湖北-襄阳市-襄城区')).toEqual({ province: '湖北省', city: '襄阳市', county: '襄城区' });
    expect(parseCounty('湖北省-直辖-神农架林区')).toEqual({ province: '湖北省', city: '', county: '神农架林区' });
    expect(parseCounty('湖北省-（省直辖县级市_县_地区）-仙桃市')).toEqual({ province: '湖北省', city: '', county: '仙桃市' });
    expect(parseCounty('贵州省-黔东南-黎平县')).toEqual({ province: '贵州省', city: '黔东南', county: '黎平县' });
    expect(parseCounty('重庆市-重庆市-万州区')).toEqual({ province: '重庆市', city: '', county: '万州区' });
    expect(parseCounty('重庆-直辖-奉节县')).toEqual({ province: '重庆市', city: '', county: '奉节县' });
    expect(parseCounty('广西壮族自治区-桂林市-平乐县')?.province).toBe('广西壮族自治区');
    expect(parseCounty('广西-桂林市-平乐县')?.province).toBe('广西壮族自治区');
    expect(parseCounty(' 湖北省 - 十堰市 - 竹溪县 ')).toEqual({ province: '湖北省', city: '十堰市', county: '竹溪县' });
    // 认不出的
    expect(parseCounty('火星省-某市-某县')).toBeNull();
    expect(parseCounty('巴东县')).toBeNull();
    expect(parseCounty('湖北省-恩施州-')).toBeNull();
  });

  it('多个区县用“；”分隔，重复去掉，坏的单独列出；写回甲方写法可以再解析回来', () => {
    const r = parseCounties('湖北省-恩施土家族苗族自治州-巴东县；湖北-恩施州-巴东县;重庆市-重庆市-万州区；乱写');
    expect(r.counties.map((c) => c.county)).toEqual(['巴东县', '万州区']);
    expect(r.bad).toEqual(['乱写']);
    for (const c of r.counties) expect(parseCounty(formatCounty(c))).toEqual(c);
    expect(formatCounty({ province: '湖北省', city: '', county: '神农架林区' })).toBe('湖北省-直辖-神农架林区');
  });

  it('文件名推方言、列名容错', () => {
    expect(dialectFromFilename('西南官话-合并2.xlsx')).toBe('西南官话');
    expect(dialectFromFilename('C:\\x\\西南官话_v3.xlsx')).toBe('西南官话');
    expect(dialectFromFilename('吴语.xlsx')).toBe('吴语');
    const m = guessOrthoColumns(['适用区县', ' 普通话 ', '正字', '音标', '备注', '序号']);
    expect(m).toEqual({ word: 2, mandarin: 1, counties: 0, phonetic: 3, conceptNo: 5, note: 4 });
    expect(guessOrthoColumns(['词项序号', '方言字', '普通话']).word).toBe(1);
    expect(guessOrthoColumns(['方言写法', '普通话', '区县']).word).toBe(0);
  });
});

describe('正字提示', () => {
  const e = (id: number, mandarin: string, word: string): OrthoEntry => ({ id, dialect: '西南官话', conceptNo: id, phonetic: '', word, mandarin, note: '', counties: [] });
  const entries = [e(1, '他', '渠'), e(2, '他们', '渠们'), e(3, '您', '您儿'), e(4, '您', '你'), e(5, '您', '您儿'), e(6, '小孩', '细伢')];

  it('长词优先：他们命中后不再报“他”；同普通话词多个方言词都返回并去重；used 看方言文本', () => {
    const h = hintsFor('他们说您家小孩真乖', '渠们说您儿屋里伢真乖', entries);
    expect(h.map((x) => [x.mandarin, x.word, x.used])).toEqual([
      ['他们', '渠们', true],
      ['您', '您儿', true],
      ['您', '你', false],
      ['小孩', '细伢', false],
    ]);
  });

  it('长词外另有单字出现时单字也命中', () => {
    const h = hintsFor('他们找他', '渠们找渠', entries);
    expect(h.map((x) => x.mandarin)).toEqual(['他们', '他']);
    expect(h.every((x) => x.used)).toBe(true);
    expect(hintsFor('', 'x', entries)).toEqual([]);
  });
});

describe('导入与区县匹配', () => {
  const HEAD = ['词项序号', '完整音标', '方言词', '普通话', '示例备注', '区县'];

  it('replace / append 两种模式；巴东县命中“您儿”；方言过滤', async () => {
    const v1 = await xlsx([
      [' 词项序号', '完整音标 ', '方言词', '普通话', '示例备注', '区县'],
      [1131, 'niər31', '您儿', '您', '尊称', '湖北省-宜昌市-兴山县；湖北省-恩施土家族苗族自治州-巴东县'],
      [1131, 'ni54', '你', '您', '尊称', '湖北省-直辖-神农架林区；云南-昆明市-呈贡区'],
      [1132, 'kʰɤ', '渠', '他', '', '湖北省-（省直辖县级市_县_地区）-仙桃市；火星-某市-某县'],
      ['', '', '', '', '', ''],
    ]);
    const a = await importFile(v1, '测试方言-合并2.xlsx', 'replace');
    expect(a.pre).toMatchObject({ dialect: '测试方言', rows: 3, concepts: 2, counties: 5, badCounties: ['火星-某市-某县'] });
    expect(a.pre.sample[0]).toMatchObject({ conceptNo: 1131, word: '您儿', phonetic: 'niər31', note: '尊称' });
    expect(a.commit).toMatchObject({ inserted: 3, removed: 0 });

    // 追加
    const v2 = await xlsx([HEAD, [1133, '', '我们', '我们', '', '湖北省-恩施土家族苗族自治州-巴东县']]);
    const b = await importFile(v2, '测试方言.xlsx', 'append');
    expect(b.commit).toMatchObject({ inserted: 1, removed: 0 });
    let list = await admin.get(`/api/orthography?dialect=${encodeURIComponent('测试方言')}`);
    expect(list.body.total).toBe(4);
    expect(list.body.dialects).toContain('测试方言');

    // 另一个方言的条目，用来验证方言过滤
    const v3 = await xlsx([HEAD, [1131, '', '侬', '您', '', '湖北省-恩施州-巴东县']]);
    await importFile(v3, '别的方言.xlsx', 'append');

    // 区县：方言为“测试方言”的巴东县
    await s.db.query(
      `insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py) values
        ('测试方言', 'x', '湖北', 'hubei', '恩施州', 'enshi', '巴东', 'badong'),
        ('没有条目的方言', 'x', '湖北省', 'hubei', '宜昌市', 'yichang', '兴山县', 'xingshan')`,
    );
    const ids = (await s.db.query<{ id: number; county: string }>("select id, county from sy_regions where county in ('巴东', '兴山县')")).rows;
    const badong = ids.find((x) => x.county === '巴东')!.id;
    const xingshan = ids.find((x) => x.county === '兴山县')!.id;
    const be = await entriesForRegion(s.db, badong);
    expect(be.map((x) => x.word).sort()).toEqual(['您儿', '我们']);
    expect(hintsFor('您好', '您儿好', be)).toMatchObject([{ word: '您儿', used: true }]);
    // 区县方言在正字表里没有条目时不限方言
    expect((await entriesForRegion(s.db, xingshan)).map((x) => x.word)).toEqual(['您儿']);

    // 区县筛选、关键词
    list = await admin.get(`/api/orthography?dialect=${encodeURIComponent('测试方言')}&province=${encodeURIComponent('湖北')}&county=${encodeURIComponent('巴东县')}`);
    expect(list.body.items.map((x: OrthoEntry) => x.word).sort()).toEqual(['您儿', '我们']);
    list = await admin.get(`/api/orthography?q=${encodeURIComponent('niər')}`);
    expect(list.body.items.map((x: OrthoEntry) => x.word)).toEqual(['您儿']);
    const counties = await admin.get(`/api/orthography/counties?dialect=${encodeURIComponent('测试方言')}`);
    expect(counties.body.find((c: { county: string }) => c.county === '巴东县')).toMatchObject({ province: '湖北省', entries: 2 });
    expect(counties.body.some((c: { county: string }) => c.county === '仙桃市')).toBe(true);

    // 覆盖：只删本方言
    const v4 = await xlsx([HEAD, [1, '', '新词', '新', '', '湖北省-十堰市-竹溪县']]);
    const d = await importFile(v4, '测试方言.xlsx', 'replace');
    expect(d.commit).toMatchObject({ inserted: 1, removed: 4 });
    list = await admin.get(`/api/orthography?dialect=${encodeURIComponent('测试方言')}`);
    expect(list.body.items.map((x: OrthoEntry) => x.word)).toEqual(['新词']);
    list = await admin.get(`/api/orthography?dialect=${encodeURIComponent('别的方言')}`);
    expect(list.body.total).toBe(1);

    // 导出列与甲方一致
    const res = await admin.raw(`/api/orthography/export?dialect=${encodeURIComponent('测试方言')}`);
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await res.arrayBuffer()) as never);
    const ws = wb.worksheets[0];
    expect(ws.getRow(1).values).toEqual([undefined, ...HEAD]);
    expect(ws.getRow(2).getCell(6).value).toBe('湖北省-十堰市-竹溪县');

    const logs = (await s.db.query<{ action: string }>("select action from audit_log where action like 'shiyin.orthography%'")).rows.map((x) => x.action);
    expect(logs.filter((x) => x === 'shiyin.orthography_import').length).toBe(4);
  });

  it('导入：缺列报错、令牌过期报错、mode 不对报错', async () => {
    const bad = await admin.post('/api/orthography/import/preview', undefined, { form: form(await xlsx([['甲', '乙'], ['1', '2']]), 'x.xlsx') });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('方言词');
    const pre = await admin.post('/api/orthography/import/preview', undefined, { form: form(await xlsx([['方言字', '普通话', '区县'], ['渠', '他', '湖北省-十堰市-竹溪县']]), 'y.xlsx') });
    expect(pre.status).toBe(200);
    expect((await admin.post('/api/orthography/import/commit', { token: pre.body.token, dialect: 'y', mode: 'xx' })).status).toBe(400);
    expect((await admin.post('/api/orthography/import/commit', { token: 'nope', dialect: 'y', mode: 'append' })).status).toBe(400);
  });

  it.skipIf(!existsSync(REAL_FILE))('甲方真实文件：3049 行、258 个词项、98 个区县，区县全部认得', async () => {
    const file = new Blob([readFileSync(REAL_FILE)]);
    const { pre, commit } = await importFile(file, '西南官话-合并2.xlsx', 'replace');
    expect(pre.dialect).toBe('西南官话');
    expect(pre.rows).toBe(3049);
    expect(pre.concepts).toBe(258);
    expect(pre.counties).toBe(98);
    expect(pre.badCounties).toEqual([]);
    expect(commit.inserted).toBe(3049);
    await s.db.query(
      `insert into sy_regions(dialect, dialect_py, province, province_py, city, city_py, county, county_py)
       values ('西南官话', 'xinanguanhua', '湖北省', 'hubei', '恩施土家族苗族自治州', 'enshi', '巴东县', 'badongxian')`,
    );
    const id = (await s.db.query<{ id: number }>("select id from sy_regions where county = '巴东县'")).rows[0].id;
    const entries = await entriesForRegion(s.db, id);
    expect(entries.every((e) => e.dialect === '西南官话')).toBe(true);
    expect(entries.find((e) => e.mandarin === '您')).toMatchObject({ word: '您儿', phonetic: 'niər31' });
    const counties = await admin.get(`/api/orthography/counties?dialect=${encodeURIComponent('西南官话')}`);
    expect(counties.body.filter((c: { entries: number }) => c.entries > 0).length).toBe(98);
  }, 60_000);
});

describe('权限', () => {
  it('普通兼职 403；审核员可新增、编辑，不能删除和导入；admin 可删除', async () => {
    const worker = await account('ortho_w', 'recorder');
    expect((await worker.get('/api/orthography')).status).toBe(403);
    expect((await worker.post('/api/orthography', { dialect: 'x', word: 'y', counties: '' })).status).toBe(403);

    for (const reviewer of [await account('ortho_r', 'recorder', true), await account('ortho_q', 'qc')]) {
      expect((await reviewer.get('/api/orthography')).status).toBe(200);
      const c = await reviewer.post('/api/orthography', { dialect: '权限方言', conceptNo: 7, word: '您儿', mandarin: '您', counties: '湖北-恩施州-巴东县；重庆市-重庆市-万州区' });
      expect(c.status).toBe(200);
      expect(c.body.counties).toEqual([{ province: '湖北省', city: '恩施州', county: '巴东县' }, { province: '重庆市', city: '', county: '万州区' }]);
      const u = await reviewer.patch(`/api/orthography/${c.body.id}`, { phonetic: 'niər31', counties: [{ province: '湖北', city: '', county: '巴东县' }] });
      expect(u.status).toBe(200);
      expect(u.body).toMatchObject({ phonetic: 'niər31', word: '您儿', counties: [{ province: '湖北省', city: '', county: '巴东县' }] });
      expect((await reviewer.patch(`/api/orthography/${c.body.id}`, { counties: '乱写' })).status).toBe(400);
      expect((await reviewer.del(`/api/orthography/${c.body.id}`)).status).toBe(403);
      expect((await reviewer.post('/api/orthography/import/commit', { token: 'x', dialect: 'x', mode: 'append' })).status).toBe(403);
      expect((await reviewer.raw('/api/orthography/export')).status).toBe(403);
      expect((await admin.del(`/api/orthography/${c.body.id}`)).status).toBe(200);
      expect((await admin.del(`/api/orthography/${c.body.id}`)).status).toBe(404);
    }
    expect((await admin.post('/api/orthography', { dialect: 'x', word: '' })).status).toBe(400);
    const logs = (await s.db.query<{ action: string }>("select action from audit_log where action in ('shiyin.orthography_create', 'shiyin.orthography_update', 'shiyin.orthography_delete')")).rows;
    expect(logs.length).toBe(6);
  });
});

describe('批量导入与按范围导出', () => {
  const HEAD = ['词项序号', '完整音标', '方言词', '普通话', '示例备注', '区县'];

  async function book(sheets: Record<string, unknown[][]>): Promise<Blob> {
    const wb = new ExcelJS.Workbook();
    for (const [name, rows] of Object.entries(sheets)) {
      const ws = wb.addWorksheet(name);
      rows.forEach((r) => ws.addRow(r));
    }
    return new Blob([await wb.xlsx.writeBuffer()]);
  }
  async function previewBatch(files: Array<[Blob, string]>) {
    const f = new FormData();
    for (const [b, n] of files) f.append('files', b, n);
    return admin.post('/api/orthography/import/preview-batch', undefined, { form: f });
  }
  async function readXlsx(res: Response) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await res.arrayBuffer()) as never);
    return wb;
  }

  it('多个文件、多工作表一次预览；坏的单独报错；覆盖模式同一方言只删一次；全部在一个事务里', async () => {
    const a = await xlsx([HEAD, [1, '', '甲一', '一', '', '湖北省-十堰市-竹溪县'], [2, '', '甲二', '二', '', '湖北省-十堰市-竹山县']]);
    const a2 = await xlsx([HEAD, [3, '', '甲三', '三', '', '湖北省-十堰市-竹溪县']]);
    const multi = await book({
      批量乙: [HEAD, [1, '', '乙一', '一', '', '重庆市-重庆市-万州区']],
      批量丙: [HEAD, [1, '', '丙一', '一', '', '湖北省-十堰市-竹溪县；重庆市-重庆市-万州区']],
      Sheet3: [['只有', '表头'], ['没有', '必填列']],
    });
    const bad = new Blob(['不是 excel']);
    const pre = await previewBatch([[a, '批量甲-合并.xlsx'], [a2, '批量甲_补充.xlsx'], [multi, '多方言.xlsx'], [bad, '坏文件.xlsx']]);
    expect(pre.status).toBe(200);
    const items = pre.body.items as Array<{ token?: string; dialect?: string; rows?: number; sheet: string; filename: string; error?: string }>;
    expect(items.map((x) => (x.error ? `ERR:${x.filename}:${x.sheet}` : `${x.dialect}:${x.rows}`))).toEqual([
      '批量甲:2', '批量甲:1', '批量乙:1', '批量丙:1', 'ERR:多方言.xlsx:Sheet3', 'ERR:坏文件.xlsx:',
    ]);
    const ok = items.filter((x) => x.token);

    // 先加一条旧数据，覆盖导入时应被删掉
    await admin.post('/api/orthography', { dialect: '批量甲', word: '旧词', mandarin: '旧', counties: '湖北省-十堰市-竹溪县' });
    const commit = await admin.post('/api/orthography/import/commit-batch', { mode: 'replace', items: ok.map((x) => ({ token: x.token, dialect: x.dialect })) });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ mode: 'replace', inserted: 5, removed: 1 });
    const jia = await admin.get(`/api/orthography?dialect=${encodeURIComponent('批量甲')}`);
    expect(jia.body.items.map((x: OrthoEntry) => x.word).sort()).toEqual(['甲一', '甲三', '甲二'].sort());

    // 令牌只能用一次；有一份过期则整批不导入
    const again = await admin.post('/api/orthography/import/commit-batch', { mode: 'append', items: [{ token: ok[0].token, dialect: '批量甲' }] });
    expect(again.status).toBe(400);
    const p2 = await previewBatch([[a2, '批量甲.xlsx']]);
    const mixed = await admin.post('/api/orthography/import/commit-batch', {
      mode: 'append', items: [{ token: p2.body.items[0].token, dialect: '批量甲' }, { token: 'nope', dialect: '批量甲' }],
    });
    expect(mixed.status).toBe(400);
    expect((await admin.get(`/api/orthography?dialect=${encodeURIComponent('批量甲')}`)).body.total).toBe(3);
    // 方言名为空报错
    expect((await admin.post('/api/orthography/import/commit-batch', { mode: 'append', items: [{ token: 'x', dialect: ' ' }] })).status).toBe(400);
  });

  it('按方言、区县、关键词、勾选导出；区县列可只留所选；多方言分表或合表；分表文件能原样批量导回', async () => {
    const dry = (body: Record<string, unknown>) => admin.post('/api/orthography/export/prepare', { ...body, dryRun: true });
    expect((await dry({ dialects: ['批量甲'] })).body.rows).toBe(3);
    expect((await dry({ dialects: ['批量甲', '批量乙', '批量丙'], counties: ['重庆市|万州区'] })).body).toMatchObject({ rows: 2, dialects: ['批量丙', '批量乙'].sort() });
    expect((await dry({ dialects: ['批量甲'], counties: ['湖北省|竹溪县'], q: '三' })).body.rows).toBe(1);
    const jia = (await admin.get(`/api/orthography?dialect=${encodeURIComponent('批量甲')}`)).body.items as OrthoEntry[];
    expect((await dry({ ids: jia.slice(0, 2).map((x) => x.id) })).body.rows).toBe(2);
    expect((await admin.post('/api/orthography/export/prepare', { dialects: ['没有的方言'] })).status).toBe(400);

    // 区县列只留所选
    let p = await admin.post('/api/orthography/export/prepare', { dialects: ['批量丙'], counties: ['重庆市|万州区'], countyColumn: 'selected' });
    expect(p.status).toBe(200);
    expect(p.body.filename).toBe('批量丙_万州区_正字表.xlsx');
    let res = await admin.raw(`/api/orthography/export/download?token=${p.body.token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain(encodeURIComponent('批量丙_万州区_正字表.xlsx'));
    let wb = await readXlsx(res);
    expect(wb.worksheets[0].getRow(2).getCell(6).value).toBe('重庆市-重庆市-万州区');
    // 下载一次后失效
    expect((await admin.raw(`/api/orthography/export/download?token=${p.body.token}`)).status).toBe(404);

    // 合表：加“方言”列
    p = await admin.post('/api/orthography/export/prepare', { dialects: ['批量甲', '批量乙'], layout: 'single' });
    wb = await readXlsx(await admin.raw(`/api/orthography/export/download?token=${p.body.token}`));
    expect(wb.worksheets.length).toBe(1);
    expect(wb.worksheets[0].getRow(1).values).toEqual([undefined, ...HEAD, '方言']);
    expect(wb.worksheets[0].actualRowCount).toBe(5);

    // 分表：每个方言一个工作表，再批量导入时按工作表名识别方言
    p = await admin.post('/api/orthography/export/prepare', { dialects: ['批量甲', '批量乙', '批量丙'] });
    expect(p.body.filename).toBe('3个方言_正字表.xlsx');
    res = await admin.raw(`/api/orthography/export/download?token=${p.body.token}`);
    const buf = await res.arrayBuffer();
    wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as never);
    expect(new Set(wb.worksheets.map((w) => w.name))).toEqual(new Set(['批量甲', '批量乙', '批量丙']));
    const back = await previewBatch([[new Blob([buf]), '正字表_正字表.xlsx']]);
    expect(back.body.items.map((x: { dialect: string; rows: number }) => `${x.dialect}:${x.rows}`).sort()).toEqual(['批量丙:1', '批量乙:1', '批量甲:3'].sort());
  });

  it('权限：审核员不能批量导入和导出', async () => {
    const reviewer = await account('ortho_batch_qc', 'qc');
    const f = new FormData();
    f.append('files', await xlsx([HEAD, [1, '', 'x', 'y', '', '湖北省-十堰市-竹溪县']]), 'a.xlsx');
    expect((await reviewer.post('/api/orthography/import/preview-batch', undefined, { form: f })).status).toBe(403);
    expect((await reviewer.post('/api/orthography/import/commit-batch', { mode: 'append', items: [] })).status).toBe(403);
    expect((await reviewer.post('/api/orthography/export/prepare', { dryRun: true })).status).toBe(403);
    expect((await reviewer.raw('/api/orthography/export/download?token=x')).status).toBe(403);
  });
});
