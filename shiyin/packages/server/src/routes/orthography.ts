/**
 * 正字表：列表/筛选、新增、编辑（审核员可用）；导入、删除、导出（仅管理员）。
 */
import ExcelJS from 'exceljs';
import { Router } from 'express';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireReviewer, requireUser } from '../auth/session';
import type { Queryable } from '../db';
import { dropData, stageData, takeData } from '../import/staging';
import { guessColumn, parseTable, TableError } from '../import/table';
import {
  canonProvince, countyKey, countyMatches, formatCounties, ORTHO_COLUMNS, parseCounties, toEntry,
  type OrthoCounty, type OrthoEntry,
} from '../orthography';
import { intParams } from '../params';
import { tableUpload } from './regions';

/** 导入时的列名识别（表头去空白后先精确、后包含；已被前面字段占用的列不再用） */
export const ORTHO_FIELDS = {
  word: { label: '方言词', required: true, guess: ['方言词', '方言字', '正字', '方言写法', '方言用字', '方言词汇', '方言'] },
  mandarin: { label: '普通话', required: true, guess: ['普通话', '普通话词', '对应普通话', '普通话词语', '词义', '释义'] },
  counties: { label: '区县', required: true, guess: ['区县', '适用区县', '区/县', '县区', '地区', '地点', '方言点'] },
  phonetic: { label: '完整音标', required: false, guess: ['完整音标', '音标', '国际音标', '注音', '读音', 'IPA', 'ipa'] },
  conceptNo: { label: '词项序号', required: false, guess: ['词项序号', '词项编号', '词项ID', '序号', '编号', '词项'] },
  note: { label: '示例备注', required: false, guess: ['示例备注', '备注', '示例', '例句', '说明'] },
} as const;
type OrthoField = keyof typeof ORTHO_FIELDS;

/** 导出列与甲方文件一致 */
const EXPORT_HEAD = ['词项序号', '完整音标', '方言词', '普通话', '示例备注', '区县'];

interface ImportRow {
  conceptNo: number | null;
  phonetic: string;
  word: string;
  mandarin: string;
  note: string;
  counties: OrthoCounty[];
}
interface Staged {
  rows: ImportRow[];
}

export function guessOrthoColumns(headers: string[]): Record<OrthoField, number> {
  const used = new Set<number>();
  const out = {} as Record<OrthoField, number>;
  for (const [k, f] of Object.entries(ORTHO_FIELDS) as Array<[OrthoField, (typeof ORTHO_FIELDS)[OrthoField]]>) {
    const i = guessColumn(headers.map((h, j) => (used.has(j) ? '\u0000' : h)), [...f.guess]);
    out[k] = i;
    if (i >= 0) used.add(i);
  }
  return out;
}

/** 方言名默认取文件名：“西南官话-合并2.xlsx”→“西南官话” */
export function dialectFromFilename(name: string): string {
  const base = String(name ?? '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').trim();
  const head = base.split(/[-_－—–（(\s]/)[0].trim();
  return (head || base).slice(0, 50);
}

const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

function parseConceptNo(v: unknown): number | null {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  return Number.isInteger(n) && n >= 0 && n < 2 ** 31 ? n : null;
}

/** 接口传进来的区县：甲方写法字符串，或 OrthoCounty 数组 */
function readCounties(v: unknown): { counties: OrthoCounty[]; bad: string[] } {
  if (typeof v === 'string') return parseCounties(v);
  if (!Array.isArray(v)) return { counties: [], bad: [] };
  const counties: OrthoCounty[] = [];
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    const o = (x ?? {}) as Partial<OrthoCounty>;
    const province = canonProvince(String(o.province ?? ''));
    const county = str(o.county, 50);
    if (!province || !county) {
      bad.push([o.province, o.city, o.county].map((s) => s ?? '').join('-'));
      continue;
    }
    const c = { province, city: str(o.city, 50), county };
    if (seen.has(countyKey(c))) continue;
    seen.add(countyKey(c));
    counties.push(c);
  }
  return { counties, bad };
}

async function insertRows(q: Queryable, dialect: string, rows: ImportRow[], userId: number) {
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    const params: unknown[] = [];
    const values = part.map((r) => {
      const b = params.length;
      params.push(dialect, r.conceptNo, r.phonetic, r.word, r.mandarin, r.note, JSON.stringify(r.counties), userId);
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8})`;
    });
    await q.query(`insert into sy_orthography(dialect, concept_no, phonetic, word, mandarin, note, counties, created_by) values ${values.join(', ')}`, params);
  }
}

export function orthographyRouter(ctx: AppCtx) {
  const r = Router();
  r.use(requireReviewer());
  intParams(r, 'id');

  /** 按方言、关键词取条目（区县筛选在内存里做：省规范名 + 区县宽松匹配）。SQLite 的 like 对英文字母本来就不分大小写，相当于 PG 的 ilike */
  async function query(dialect: string, q: string): Promise<OrthoEntry[]> {
    const like = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const rows = await ctx.db.query<Parameters<typeof toEntry>[0]>(
      `select ${ORTHO_COLUMNS} from sy_orthography
        where ($1 is null or dialect = $1)
          and ($2 is null or word like $2 escape '\\' or mandarin like $2 escape '\\' or phonetic like $2 escape '\\' or note like $2 escape '\\')
        order by dialect, concept_no nulls last, id`,
      [dialect || null, like],
    );
    return rows.rows.map(toEntry);
  }

  async function dialects(): Promise<string[]> {
    return (await ctx.db.query<{ dialect: string }>('select distinct dialect from sy_orthography order by dialect')).rows.map((x) => x.dialect);
  }

  r.get('/', async (req, res) => {
    const dialect = str(req.query.dialect, 50);
    const province = str(req.query.province, 50);
    const county = str(req.query.county, 50);
    const q = str(req.query.q, 50);
    const size = Math.min(500, Math.max(1, Number(req.query.size) || 50));
    let list = await query(dialect, q);
    if (county) list = list.filter((e) => e.counties.some((c) => countyMatches(c, province || c.province, county)));
    else if (province) {
      const p = canonProvince(province);
      list = list.filter((e) => e.counties.some((c) => c.province === p));
    }
    const total = list.length;
    const pages = Math.max(1, Math.ceil(total / size));
    const page = Math.min(pages, Math.max(1, Number(req.query.page) || 1));
    res.json({ total, page, size, items: list.slice((page - 1) * size, page * size), dialects: await dialects() });
  });

  /** 区县下拉：正字表里出现过的区县 + 系统里的区县（后者条目数可能为 0） */
  r.get('/counties', async (req, res) => {
    const dialect = str(req.query.dialect, 50);
    const list = await query(dialect, '');
    const map = new Map<string, { province: string; city: string; county: string; entries: number }>();
    for (const e of list) {
      for (const c of e.counties) {
        const k = countyKey(c);
        const it = map.get(k);
        if (it) {
          it.entries++;
          if (!it.city && c.city) it.city = c.city;
        } else map.set(k, { province: c.province, city: c.city, county: c.county, entries: 1 });
      }
    }
    const items = [...map.values()];
    const regions = (await ctx.db.query<{ province: string; city: string; county: string }>('select province, city, county from sy_regions where active')).rows;
    for (const g of regions) {
      if (items.some((it) => countyMatches(it, g.province, g.county))) continue;
      items.push({ province: canonProvince(g.province) ?? g.province, city: g.city, county: g.county, entries: 0 });
    }
    items.sort((a, b) => a.province.localeCompare(b.province, 'zh') || a.county.localeCompare(b.county, 'zh'));
    res.json(items);
  });

  /** 校验新增 / 编辑的字段；partial=true 时没传的字段不管 */
  function readBody(body: Record<string, unknown>, partial: boolean): { error: string } | { set: Partial<ImportRow & { dialect: string }> } {
    const set: Partial<ImportRow & { dialect: string }> = {};
    const has = (k: string) => !partial || body[k] !== undefined;
    if (has('dialect')) {
      set.dialect = str(body.dialect, 50);
      if (!set.dialect) return { error: '请填写方言' };
    }
    if (has('word')) {
      set.word = str(body.word, 100);
      if (!set.word) return { error: '请填写方言词' };
    }
    if (has('mandarin')) set.mandarin = str(body.mandarin, 100);
    if (has('phonetic')) set.phonetic = str(body.phonetic, 200);
    if (has('note')) set.note = str(body.note, 500);
    if (has('conceptNo')) {
      const raw = body.conceptNo;
      set.conceptNo = parseConceptNo(raw);
      if (set.conceptNo === null && raw !== null && raw !== undefined && String(raw).trim() !== '') return { error: '词项序号应为整数' };
    }
    if (has('counties')) {
      const { counties, bad } = readCounties(body.counties);
      if (bad.length) return { error: `认不出这些区县写法：${bad.join('；')}（应写成“省-市-区县”，多个用“；”分隔）` };
      set.counties = counties;
    }
    return { set };
  }

  r.post('/', async (req, res) => {
    const b = readBody(req.body ?? {}, false);
    if ('error' in b) return res.status(400).json({ error: b.error });
    const s = b.set;
    const row = (await ctx.db.query<Parameters<typeof toEntry>[0]>(
      `insert into sy_orthography(dialect, concept_no, phonetic, word, mandarin, note, counties, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning ${ORTHO_COLUMNS}`,
      [s.dialect, s.conceptNo ?? null, s.phonetic ?? '', s.word, s.mandarin ?? '', s.note ?? '', JSON.stringify(s.counties ?? []), req.user!.id],
    )).rows[0];
    const entry = toEntry(row);
    await audit(ctx.db, req.user!.id, 'orthography_create', String(entry.id), { dialect: entry.dialect, word: entry.word, mandarin: entry.mandarin });
    res.json(entry);
  });

  r.patch('/:id', async (req, res) => {
    const id = Number(req.params.id);
    const b = readBody(req.body ?? {}, true);
    if ('error' in b) return res.status(400).json({ error: b.error });
    const cols: Record<string, string> = { dialect: 'dialect', conceptNo: 'concept_no', phonetic: 'phonetic', word: 'word', mandarin: 'mandarin', note: 'note', counties: 'counties' };
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [k, v] of Object.entries(b.set)) {
      params.push(k === 'counties' ? JSON.stringify(v) : v);
      sets.push(`${cols[k]} = $${params.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: '没有要修改的内容' });
    const old = (await ctx.db.query<Parameters<typeof toEntry>[0]>(`select ${ORTHO_COLUMNS} from sy_orthography where id = $1`, [id])).rows[0];
    if (!old) return res.status(404).json({ error: '条目不存在' });
    params.push(id);
    const row = (await ctx.db.query<Parameters<typeof toEntry>[0]>(
      `update sy_orthography set ${sets.join(', ')}, updated_at = now() where id = $${params.length} returning ${ORTHO_COLUMNS}`,
      params,
    )).rows[0];
    const before = toEntry(old);
    const changed = Object.fromEntries(Object.keys(b.set).map((k) => [k, { from: before[k as keyof OrthoEntry], to: (b.set as Record<string, unknown>)[k] }]));
    await audit(ctx.db, req.user!.id, 'orthography_update', String(id), { word: before.word, changed });
    res.json(toEntry(row));
  });

  r.delete('/:id', requireUser('admin'), async (req, res) => {
    const id = Number(req.params.id);
    const row = (await ctx.db.query<Parameters<typeof toEntry>[0]>(`delete from sy_orthography where id = $1 returning ${ORTHO_COLUMNS}`, [id])).rows[0];
    if (!row) return res.status(404).json({ error: '条目不存在' });
    const e = toEntry(row);
    await audit(ctx.db, req.user!.id, 'orthography_delete', String(id), { dialect: e.dialect, conceptNo: e.conceptNo, word: e.word, mandarin: e.mandarin, counties: formatCounties(e.counties) });
    res.json({ ok: true });
  });

  r.post('/import/preview', requireUser('admin'), tableUpload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: '请选择文件' });
    try {
      const table = await parseTable(new Uint8Array(req.file.buffer), req.file.originalname);
      const m = guessOrthoColumns(table.headers);
      const missing = (Object.keys(ORTHO_FIELDS) as OrthoField[]).filter((k) => ORTHO_FIELDS[k].required && m[k] < 0);
      if (missing.length) {
        return res.status(400).json({ error: `没认出“${missing.map((k) => ORTHO_FIELDS[k].label).join('、')}”列，表头应为：${EXPORT_HEAD.join(' | ')}` });
      }
      const cell = (row: string[], k: OrthoField) => (m[k] >= 0 ? row[m[k]] ?? '' : '');
      const rows: ImportRow[] = [];
      const bad = new Set<string>();
      const concepts = new Set<number>();
      const counties = new Set<string>();
      let skipped = 0;
      for (const row of table.rows) {
        const word = str(cell(row, 'word'), 100);
        if (!word) {
          if (row.some((c) => c !== '')) skipped++;
          continue;
        }
        const pc = parseCounties(cell(row, 'counties'));
        for (const x of pc.bad) bad.add(x);
        for (const c of pc.counties) counties.add(countyKey(c));
        const conceptNo = parseConceptNo(cell(row, 'conceptNo'));
        if (conceptNo !== null) concepts.add(conceptNo);
        rows.push({ conceptNo, phonetic: str(cell(row, 'phonetic'), 200), word, mandarin: str(cell(row, 'mandarin'), 100), note: str(cell(row, 'note'), 500), counties: pc.counties });
      }
      if (!rows.length) return res.status(400).json({ error: '表格里没有可导入的行（方言词列都是空的）' });
      const token = stageData('orthography', req.user!.id, { rows } satisfies Staged, req.file.originalname);
      res.json({
        token,
        filename: req.file.originalname,
        dialect: dialectFromFilename(req.file.originalname),
        rows: rows.length,
        skipped,
        concepts: concepts.size,
        counties: counties.size,
        badCounties: [...bad],
        headers: table.headers,
        mapping: m,
        sample: rows.slice(0, 8).map((x) => ({ ...x, countiesText: formatCounties(x.counties) })),
      });
    } catch (err) {
      if (err instanceof TableError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  r.post('/import/commit', requireUser('admin'), async (req, res) => {
    const token = String(req.body?.token ?? '');
    const dialect = str(req.body?.dialect, 50);
    const mode = req.body?.mode;
    if (!dialect) return res.status(400).json({ error: '请填写方言名' });
    if (mode !== 'replace' && mode !== 'append') return res.status(400).json({ error: '请选择导入方式（覆盖该方言 / 追加）' });
    const s = takeData<Staged>(token, 'orthography', req.user!.id);
    if (!s) return res.status(400).json({ error: '导入已过期，请重新上传' });
    const rows = s.data.rows;
    const removed = await ctx.db.tx(async (q) => {
      let n = 0;
      if (mode === 'replace') n = (await q.query('delete from sy_orthography where dialect = $1', [dialect])).rowCount;
      await insertRows(q, dialect, rows, req.user!.id);
      return n;
    });
    dropData(token);
    await audit(ctx.db, req.user!.id, 'orthography_import', dialect, { file: s.filename, mode, inserted: rows.length, removed });
    res.json({ dialect, mode, inserted: rows.length, removed });
  });

  r.get('/export', requireUser('admin'), async (req, res) => {
    const dialect = str(req.query.dialect, 50);
    const list = await query(dialect, '');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet((dialect || '正字表').replace(/[\\/?*[\]:]/g, '').slice(0, 31) || '正字表');
    ws.addRow(EXPORT_HEAD).font = { bold: true };
    for (const e of list) ws.addRow([e.conceptNo ?? '', e.phonetic, e.word, e.mandarin, e.note, formatCounties(e.counties)]);
    ws.columns.forEach((col, i) => { col.width = [10, 16, 12, 12, 20, 60][i] ?? 12; });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const name = `${dialect || '正字表'}_正字表.xlsx`;
    await audit(ctx.db, req.user!.id, 'orthography_export', dialect, { rows: list.length });
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="orthography.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.end(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  return r;
}
