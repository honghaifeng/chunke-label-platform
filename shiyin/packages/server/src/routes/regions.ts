/**
 * 区县（台账）：列表、编辑、从《台账.xlsx》导入。
 */
import { Router } from 'express';
import multer from 'multer';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { cityPinyin, countyPinyin, isMunicipality, needsReview, provincePinyin, toPinyin } from '../import/pinyin';
import { dropStaged, stage, takeStaged } from '../import/staging';
import { guessColumn, parseTable, TableError } from '../import/table';
import { rowsToAreas, tableToRows, textToRows, type AreaRow } from '../import/areaTable';
import { loadRegions, matchRegions, type RegionRow } from '../regionMatch';

// 浏览器按 UTF-8 发中文文件名，multer 默认按 latin1 解，会乱码
export const tableUpload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: 20 * 1024 * 1024, files: 1 } });

export const LEDGER_FIELDS = {
  province: { label: '省', required: true, guess: ['省份', '省', '省级', '所属省'] },
  city: { label: '市', required: false, guess: ['地级市', '城市', '市', '地级', '所属市'] },
  county: { label: '区县', required: true, guess: ['区县', '区/县', '县区', '区县级', '区/县级', '县', '区'] },
  dialect: { label: '主要方言', required: true, guess: ['主要方言', '方言'] },
  area: { label: '主要片区', required: false, guess: ['主要片区', '方言片区', '片区', '方言片'] },
  trial: { label: '是否试标', required: false, guess: ['是否试标', '试标', '试录'] },
  batch: { label: '批次', required: false, guess: ['批次', '批'] },
} as const;

type LedgerField = keyof typeof LEDGER_FIELDS;
export type LedgerMapping = Record<LedgerField, number>;

export interface RegionDraft {
  province: string; provincePy: string;
  city: string; cityPy: string;
  county: string; countyPy: string;
  dialect: string; dialectPy: string;
  area: string; isTrial: boolean; batch: string;
  municipality: boolean; review: boolean;
}

export function buildRegionDrafts(rows: string[][], m: LedgerMapping): { drafts: RegionDraft[]; errors: string[] } {
  const errors: string[] = [];
  const drafts: RegionDraft[] = [];
  const seen = new Set<string>();
  const col = (r: string[], f: LedgerField) => (m[f] >= 0 ? (r[m[f]] ?? '').trim() : '');
  rows.forEach((r, i) => {
    const line = i + 2; // 表头是第 1 行
    const province = col(r, 'province');
    let city = col(r, 'city');
    const county = col(r, 'county');
    const dialect = col(r, 'dialect');
    if (!province && !county && !dialect) return; // 空行
    if (!province || !county || !dialect) {
      errors.push(`第 ${line} 行：省、区县、主要方言不能为空`);
      return;
    }
    const municipality = isMunicipality(province);
    // 直辖市：目录只有 省/区 两级（交付格式示例 wuyu/shanghai/qingpuqu）
    if (municipality && (city === '' || city === province || /^(市辖区|县|郊县)$/.test(city) || city.replace(/市$/, '') === province.replace(/市$/, ''))) city = '';
    const key = `${province}|${city}|${county}`;
    if (seen.has(key)) {
      errors.push(`第 ${line} 行：${province}${city}${county} 重复，已跳过`);
      return;
    }
    seen.add(key);
    const trialRaw = col(r, 'trial').toUpperCase();
    drafts.push({
      province, provincePy: provincePinyin(province),
      city, cityPy: city ? cityPinyin(city) : '',
      county, countyPy: countyPinyin(county),
      dialect, dialectPy: toPinyin(dialect),
      area: col(r, 'area'),
      isTrial: ['Y', 'YES', '是', '1', 'TRUE', '√'].includes(trialRaw),
      batch: col(r, 'batch'),
      municipality,
      review: needsReview(province, city, county, dialect),
    });
  });
  return { drafts, errors };
}

/** 每行配置对应到哪个区县、会怎么改 */
function planAreas(rows: AreaRow[], regions: RegionRow[]) {
  return rows.map((row) => {
    const hit = matchRegions(regions, row);
    if (hit.length > 1) return { ...row, action: 'ambiguous' as const, regionId: null, oldArea: '', note: `匹配到 ${hit.length} 个同名区县，请写全省市` };
    if (!hit.length) return { ...row, action: 'create' as const, regionId: null, oldArea: '', note: '系统里还没有这个区县，先保存配置，以后导入需求包时自动用上' };
    const g = hit[0];
    return { ...row, action: g.area === row.area ? ('same' as const) : ('update' as const), regionId: g.id, oldArea: g.area, note: '' };
  });
}

export function regionsRouter(ctx: AppCtx) {
  const r = Router();

  /** 区县片区配置：全部区县及片区、用在哪些批次 */
  r.get('/areas', requireUser('admin'), async (_req, res) => {
    const rows = await ctx.db.query(
      `select g.id, g.province, g.city, g.county, g.dialect, g.area,
              (select string_agg(name, '、') from (select distinct b.name from sy_packages k join sy_batches b on b.id = k.batch_id where k.region_id = g.id)) as batches,
              (select count(*) from sy_sentences s where s.region_id = g.id and s.batch_id is not null) as sentences
         from sy_regions g order by g.province, g.city, g.county`,
    );
    res.json(rows.rows);
  });

  /** 批量配置片区第一步：上传 xlsx/csv，或粘贴从 Excel 复制的内容，返回每行会怎么改 */
  r.post('/areas/preview', requireUser('admin'), tableUpload.single('file'), async (req, res) => {
    let all: string[][];
    try {
      if (req.file) all = tableToRows(await parseTable(new Uint8Array(req.file.buffer), req.file.originalname));
      else if (typeof req.body?.text === 'string' && req.body.text.trim()) all = textToRows(req.body.text);
      else return res.status(400).json({ error: '请粘贴片区表，或选择 xlsx / csv 文件' });
    } catch (err) {
      if (err instanceof TableError) return res.status(400).json({ error: err.message });
      throw err;
    }
    const { rows, errors } = rowsToAreas(all);
    res.json({ rows: planAreas(rows, await loadRegions(ctx.db)), errors });
  });

  /** 批量配置片区第二步：写入。已有区县改片区；没有的先建好（拼音用内置表，导入需求包时会换成甲方的） */
  r.post('/areas/apply', requireUser('admin'), async (req, res) => {
    const input: AreaRow[] = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const rows = input
      .map((x, i) => ({ line: Number(x.line) || i + 1, province: String(x.province ?? '').trim(), city: String(x.city ?? '').trim(), county: String(x.county ?? '').trim(), dialect: String(x.dialect ?? '').trim(), area: String(x.area ?? '').trim().slice(0, 30) }))
      .filter((x) => x.province && x.county);
    if (!rows.length) return res.status(400).json({ error: '没有可保存的行' });
    const result = await ctx.db.tx(async (q) => {
      const n = { updated: 0, created: 0, same: 0, skipped: 0 };
      for (const p of planAreas(rows, await loadRegions(q))) {
        if (p.action === 'same') n.same++;
        else if (p.action === 'ambiguous') n.skipped++;
        else if (p.action === 'update') {
          await q.query('update sy_regions set area = $2 where id = $1', [p.regionId, p.area]);
          n.updated++;
        } else {
          await q.query(
            `insert into sy_regions(dialect, dialect_py, area, province, province_py, city, city_py, county, county_py)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (province, city, county) do update set area = excluded.area`,
            [p.dialect, p.dialect ? toPinyin(p.dialect) : '', p.area, p.province, provincePinyin(p.province), p.city, p.city ? cityPinyin(p.city) : '', p.county, countyPinyin(p.county)],
          );
          n.created++;
        }
      }
      return n;
    });
    await audit(ctx.db, req.user!.id, 'area_config', '', result);
    res.json(result);
  });

  /** 管理员看全部；录音员只看自己负责的 */
  r.get('/', requireUser('admin', 'recorder', 'qc'), async (req, res) => {
    const own = req.user!.role === 'recorder';
    const rows = await ctx.db.query(
      `select g.id, g.dialect, g.dialect_py as "dialectPy", g.area, g.province, g.province_py as "provincePy",
              g.city, g.city_py as "cityPy", g.county, g.county_py as "countyPy", g.is_trial as "isTrial", g.batch, g.active,
              (select count(*) from sy_sentences s where s.region_id = g.id and s.status <> 'disabled') as "sentenceTotal",
              (select count(*) from sy_sentences s where s.region_id = g.id and s.status = 'done') as "sentenceDone",
              (select count(*) from sy_speakers p where p.region_id = g.id) as "speakerCount",
              (select coalesce(sum(voice_sec), 0) from sy_recordings c where c.region_id = g.id and c.status in ('pending_review', 'approved')) as "voiceSec"
         from sy_regions g
        where ($1 is null or g.id in (select region_id from sy_recorder_regions where user_id = $1))
        order by g.dialect, g.province, g.city, g.county`,
      [own ? req.user!.id : null],
    );
    res.json(rows.rows);
  });

  r.patch('/:id', requireUser('admin'), async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body ?? {};
    const sets: string[] = [];
    const vals: unknown[] = [];
    const py = /^[a-z0-9]{1,60}$/;
    for (const [k, colName] of [['dialectPy', 'dialect_py'], ['provincePy', 'province_py'], ['cityPy', 'city_py'], ['countyPy', 'county_py']] as const) {
      if (b[k] === undefined) continue;
      if (!(k === 'cityPy' && b[k] === '') && !py.test(b[k])) return res.status(400).json({ error: '拼音只能是小写字母和数字' });
      vals.push(b[k]);
      sets.push(`${colName} = $${vals.length}`);
    }
    for (const [k, colName] of [['area', 'area'], ['batch', 'batch']] as const) {
      if (typeof b[k] === 'string') { vals.push(b[k].trim().slice(0, 30)); sets.push(`${colName} = $${vals.length}`); }
    }
    for (const [k, colName] of [['isTrial', 'is_trial'], ['active', 'active']] as const) {
      if (typeof b[k] === 'boolean') { vals.push(b[k]); sets.push(`${colName} = $${vals.length}`); }
    }
    if (!sets.length) return res.status(400).json({ error: '没有要修改的内容' });
    vals.push(id);
    const u = await ctx.db.query(`update sy_regions set ${sets.join(', ')} where id = $${vals.length}`, vals);
    if (!u.rowCount) return res.status(404).json({ error: '区县不存在' });
    await audit(ctx.db, req.user!.id, 'region_update', String(id), b);
    res.json({ ok: true });
  });

  /** 第一步：上传台账，返回表头、猜测的列对应关系和预览 */
  r.post('/import/preview', requireUser('admin'), tableUpload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: '请选择文件' });
    try {
      const name = req.file.originalname;
      const table = await parseTable(new Uint8Array(req.file.buffer), name);
      const mapping = Object.fromEntries(
        Object.entries(LEDGER_FIELDS).map(([k, f]) => [k, guessColumn(table.headers, [...f.guess])]),
      ) as LedgerMapping;
      // 甲方说明：E 列是主要方言、G 列为 Y 的是试标区县；表头认不出时按列号兜底
      if (mapping.dialect < 0 && table.headers.length > 4) mapping.dialect = 4;
      if (mapping.trial < 0 && table.headers.length > 6) mapping.trial = 6;
      const token = stage('ledger', req.user!.id, table, name);
      res.json({ token, filename: name, headers: table.headers, rowCount: table.rows.length, sample: table.rows.slice(0, 8), fields: LEDGER_FIELDS, mapping });
    } catch (err) {
      if (err instanceof TableError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  /** 第二步：按确认的列对应关系生成预览（dryRun）或写入 */
  r.post('/import/commit', requireUser('admin'), async (req, res) => {
    const s = takeStaged(String(req.body?.token ?? ''), 'ledger', req.user!.id);
    if (!s) return res.status(400).json({ error: '导入已过期，请重新上传' });
    const mapping = req.body?.mapping as LedgerMapping;
    for (const [k, f] of Object.entries(LEDGER_FIELDS)) {
      if (f.required && !(Number.isInteger(mapping?.[k as LedgerField]) && mapping[k as LedgerField] >= 0)) {
        return res.status(400).json({ error: `请指定“${f.label}”对应哪一列` });
      }
    }
    const { drafts, errors } = buildRegionDrafts(s.table.rows, mapping);
    if (req.body?.dryRun) return res.json({ drafts, errors });

    let created = 0;
    let updated = 0;
    await ctx.db.tx(async (q) => {
      for (const d of drafts) {
        // 先看这个区县在不在，好区分“新建”和“更新”
        const existed = (await q.query('select 1 from sy_regions where province = $1 and city = $2 and county = $3', [d.province, d.city, d.county])).rowCount > 0;
        await q.query(
          `insert into sy_regions(dialect, dialect_py, area, province, province_py, city, city_py, county, county_py, is_trial, batch)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           on conflict (province, city, county) do update set
             dialect = excluded.dialect, area = excluded.area,
             -- 方言名没变就保留原拼音（管理员可能手改过）
             dialect_py = case when sy_regions.dialect = excluded.dialect then sy_regions.dialect_py else excluded.dialect_py end,
             is_trial = excluded.is_trial, batch = excluded.batch`,
          [d.dialect, d.dialectPy, d.area, d.province, d.provincePy, d.city, d.cityPy, d.county, d.countyPy, d.isTrial, d.batch],
        );
        if (existed) updated++;
        else created++;
      }
    });
    dropStaged(String(req.body.token));
    await audit(ctx.db, req.user!.id, 'ledger_import', s.filename, { created, updated, errors: errors.length });
    res.json({ created, updated, errors });
  });

  return r;
}
