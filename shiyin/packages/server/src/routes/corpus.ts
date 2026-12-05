/**
 * 语料（句子池）：按区县导入甲方语料、查看。
 * 甲方的方言文本原样入库作为 raw_transcript，不做任何修改；格式问题只统计提示，录音时由录音员在 transcript 里修正。
 */
import { Router } from 'express';
import { hasTextErrors, lintTranscript } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { audit } from '../audit';
import { requireUser } from '../auth/session';
import { dropStaged, stage, takeStaged } from '../import/staging';
import { guessColumn, parseTable, TableError } from '../import/table';
import { tableUpload } from './regions';

export const CORPUS_FIELDS = {
  dialectText: { label: '方言文本', required: true, guess: ['方言文本', '方言', '方言转写', '方言句子', 'raw_transcript'] },
  mandarinText: { label: '普通话文本', required: true, guess: ['普通话文本', '普通话', '标准文本', '书面语', 'standardized_text'] },
  category: { label: '类别', required: false, guess: ['类别', '类型', '分类', '语料类型'] },
} as const;

type CorpusField = keyof typeof CORPUS_FIELDS;
type CorpusMapping = Record<CorpusField, number>;
type Category = 'normal' | 'long' | 'number' | 'proper';

export function parseCategory(raw: string): Category {
  const t = raw.trim();
  if (/长难/.test(t) || t === 'long') return 'long';
  if (/数字/.test(t) || t === 'number') return 'number';
  if (/专有|专名|名词/.test(t) || t === 'proper') return 'proper';
  return 'normal';
}

export function corpusRouter(ctx: AppCtx) {
  const r = Router({ mergeParams: true });

  async function region(id: number) {
    return (await ctx.db.query<{ id: number; county: string }>('select id, county from sy_regions where id = $1', [id])).rows[0];
  }

  r.post('/preview', requireUser('admin'), tableUpload.single('file'), async (req, res) => {
    const g = await region(Number(req.params.regionId));
    if (!g) return res.status(404).json({ error: '区县不存在' });
    if (!req.file) return res.status(400).json({ error: '请选择文件' });
    try {
      const table = await parseTable(new Uint8Array(req.file.buffer), req.file.originalname);
      const mapping = Object.fromEntries(
        Object.entries(CORPUS_FIELDS).map(([k, f]) => [k, guessColumn(table.headers, [...f.guess])]),
      ) as CorpusMapping;
      const token = stage(`corpus:${g.id}`, req.user!.id, table, req.file.originalname);
      res.json({ token, filename: req.file.originalname, headers: table.headers, rowCount: table.rows.length, sample: table.rows.slice(0, 8), fields: CORPUS_FIELDS, mapping });
    } catch (err) {
      if (err instanceof TableError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  r.post('/commit', requireUser('admin'), async (req, res) => {
    const g = await region(Number(req.params.regionId));
    if (!g) return res.status(404).json({ error: '区县不存在' });
    const token = String(req.body?.token ?? '');
    const s = takeStaged(token, `corpus:${g.id}`, req.user!.id);
    if (!s) return res.status(400).json({ error: '导入已过期，请重新上传' });
    const m = req.body?.mapping as CorpusMapping;
    for (const [k, f] of Object.entries(CORPUS_FIELDS)) {
      if (f.required && !(Number.isInteger(m?.[k as CorpusField]) && m[k as CorpusField] >= 0)) {
        return res.status(400).json({ error: `请指定“${f.label}”对应哪一列` });
      }
    }

    const existing = new Set((await ctx.db.query<{ t: string }>('select text_dialect as t from sy_sentences where region_id = $1', [g.id])).rows.map((x) => x.t));
    const otherRegions = new Set((await ctx.db.query<{ t: string }>('select text_dialect as t from sy_sentences where region_id <> $1', [g.id])).rows.map((x) => x.t));
    const items: Array<{ dialect: string; mandarin: string; category: Category }> = [];
    const errors: string[] = [];
    let duplicates = 0;
    let crossRegionDuplicates = 0;
    let formatIssues = 0;
    const formatSamples: string[] = [];
    const seen = new Set<string>();
    s.table.rows.forEach((row, i) => {
      const line = i + 2;
      const dialect = (row[m.dialectText] ?? '').trim();
      const mandarin = (row[m.mandarinText] ?? '').trim();
      if (!dialect && !mandarin) return;
      if (!dialect || !mandarin) {
        errors.push(`第 ${line} 行：方言文本和普通话文本都不能为空`);
        return;
      }
      if (seen.has(dialect) || existing.has(dialect)) {
        duplicates++;
        return;
      }
      seen.add(dialect);
      if (otherRegions.has(dialect)) crossRegionDuplicates++;
      if (hasTextErrors(lintTranscript(dialect))) {
        formatIssues++;
        if (formatSamples.length < 5) formatSamples.push(`第 ${line} 行：${dialect}`);
      }
      const category = m.category >= 0 ? parseCategory(row[m.category] ?? '') : 'normal';
      items.push({ dialect, mandarin, category });
    });

    const counts = { normal: 0, long: 0, number: 0, proper: 0 } as Record<Category, number>;
    for (const it of items) counts[it.category]++;
    const summary = { toImport: items.length, duplicates, crossRegionDuplicates, formatIssues, formatSamples, categories: counts, errors };
    if (req.body?.dryRun) return res.json(summary);

    await ctx.db.tx(async (q) => {
      const start = (await q.query<{ n: number }>('select coalesce(max(seq), 0) as n from sy_sentences where region_id = $1', [g.id])).rows[0].n;
      const batch = `${new Date().toISOString().slice(0, 10)} ${s.filename}`.slice(0, 200);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        await q.query(
          `insert into sy_sentences(region_id, seq, text_dialect, text_mandarin, category, import_batch) values ($1, $2, $3, $4, $5, $6)`,
          [g.id, start + i + 1, it.dialect, it.mandarin, it.category, batch],
        );
      }
    });
    dropStaged(token);
    await audit(ctx.db, req.user!.id, 'corpus_import', `${g.id}`, { file: s.filename, ...summary, formatSamples: undefined });
    res.json(summary);
  });

  r.get('/', requireUser('admin', 'qc'), async (req, res) => {
    const id = Number(req.params.regionId);
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const page = Math.max(1, Number(req.query.page) || 1);
    const size = 100;
    const rows = await ctx.db.query(
      `select id, seq, text_dialect as "textDialect", text_mandarin as "textMandarin", category, status, recording_id as "recordingId"
         from sy_sentences where region_id = $1 and ($2 is null or status = $2) order by seq limit ${size} offset $3`,
      [id, status, (page - 1) * size],
    );
    const total = (await ctx.db.query<{ n: number }>('select count(*) as n from sy_sentences where region_id = $1 and ($2 is null or status = $2)', [id, status])).rows[0].n;
    res.json({ items: rows.rows, total, page, size });
  });

  return r;
}
