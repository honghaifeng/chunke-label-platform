/**
 * 发音人档案。录音员在手机上为发音人建档；不符合甲方要求的直接拦截。
 */
import { Router } from 'express';
import { ageBand, checkDistribution, CONSENT_VERSION, SPEAKER_QUOTA_SEC, speakerProblems, type SpeakerInput } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { regionOf, withRegion } from '../access';
import { audit } from '../audit';
import { requireUser } from '../auth/session';

export function speakersRouter(ctx: AppCtx) {
  const r = Router({ mergeParams: true });
  r.use(requireUser('admin', 'recorder', 'qc'), withRegion(ctx.db));

  r.get('/', async (req, res) => {
    const g = regionOf(req);
    const rows = await ctx.db.query<{ id: number; code: string; name_abbr: string; gender: string; age: number; occupation: string; voice_sec: number; recordings: number; created_at: Date }>(
      `select p.id, p.code, p.name_abbr, p.gender, p.age, p.occupation, p.created_at,
              coalesce(sum(c.voice_sec) filter (where c.status in ('pending_review', 'approved')), 0) as voice_sec,
              count(c.id) filter (where c.status in ('pending_review', 'approved')) as recordings
         from sy_speakers p left join sy_recordings c on c.speaker_id = p.id
        where p.region_id = $1 group by p.id order by p.id desc`,
      [g.id],
    );
    res.json(rows.rows.map((p) => ({
      id: p.id, code: p.code, nameAbbr: p.name_abbr, gender: p.gender, age: p.age, band: ageBand(p.age), occupation: p.occupation,
      voiceSec: p.voice_sec, recordings: p.recordings, quotaLeftSec: Math.max(0, SPEAKER_QUOTA_SEC - p.voice_sec),
      createdAt: new Date(p.created_at).toISOString(),
    })));
  });

  /** 本区县发音人的年龄、性别分布，以及“优先找谁”的提示 */
  r.get('/distribution', async (req, res) => {
    const rows = (await ctx.db.query<{ age: number; gender: string }>('select age, gender from sy_speakers where region_id = $1', [regionOf(req).id])).rows;
    const d = { young: 0, middle: 0, old: 0, male: 0, female: 0 };
    for (const p of rows) {
      const b = ageBand(p.age);
      if (b) d[b]++;
      if (p.gender === 'male') d.male++;
      else d.female++;
    }
    res.json({ counts: d, total: rows.length, ...checkDistribution(d) });
  });

  r.post('/', requireUser('admin', 'recorder'), async (req, res) => {
    const g = regionOf(req);
    const b = req.body ?? {};
    const input: SpeakerInput = {
      nameAbbr: String(b.nameAbbr ?? '').trim(), gender: b.gender, age: Number(b.age), occupation: String(b.occupation ?? ''),
      nativeProvince: String(b.nativeProvince ?? '').trim(), nativeCity: String(b.nativeCity ?? '').trim(), nativeCounty: String(b.nativeCounty ?? '').trim(),
      residence: String(b.residence ?? '').trim(),
      longTermLocal: b.longTermLocal === true, parentsLocal: b.parentsLocal === true, preschoolDialect: b.preschoolDialect === true,
      otherDialects: b.otherDialects !== false, literate: b.literate === true, consent: b.consent === true,
    };
    const problems = speakerProblems(input, g);
    if (problems.length) return res.status(400).json({ error: problems[0], problems });
    const created = await ctx.db.tx(async (q) => {
      // 区县内编号递增：spk001、spk002…（并发时靠唯一约束兜底）
      const n = (await q.query<{ n: number }>(`select coalesce(max(cast(substr(code, 4) as integer)), 0) as n from sy_speakers where region_id = $1`, [g.id])).rows[0].n;
      const code = `spk${String(n + 1).padStart(3, '0')}`;
      const row = (await q.query<{ id: number }>(
        `insert into sy_speakers(region_id, code, name_abbr, gender, age, native_province, native_city, native_county, residence, long_term_local,
                              occupation, parents_local, preschool_dialect, other_dialects, literate, consent_version, consent_at, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now(), $17) returning id`,
        [g.id, code, input.nameAbbr, input.gender, input.age, input.nativeProvince, input.nativeCity, input.nativeCounty, input.residence,
          input.longTermLocal, input.occupation, input.parentsLocal, input.preschoolDialect, input.otherDialects, input.literate, CONSENT_VERSION, req.user!.id],
      )).rows[0];
      return { id: row.id, code };
    });
    await audit(ctx.db, req.user!.id, 'speaker_create', `${g.id}/${created.code}`);
    res.json(created);
  });

  return r;
}
