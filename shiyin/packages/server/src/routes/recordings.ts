/**
 * 录音上传与查看。
 *
 * 上传规则：
 * - 按客户端生成的 id 幂等：断网补传、重复提交只保存一次；
 * - 服务端解码 WAV 重新机检（与手机同一套代码）；不通过的记为 machine_failed，句子放回句子池；
 * - 任务包模式：transcript 直接用甲方原文（兼职只管读，不改文字；文字校对在标注平台做）；
 *   旧的句子池模式：transcript 必须通过文本规范检查；
 * - 同一段音频（sha256）不能交两次；这句已经被别人录过的，拒收（409），手机端从队列里移除并提示。
 */
import { createHash } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { analyze, decodeWav, DEFAULT_QC_CONFIG, hasTextErrors, lintTranscript, NOISE_SCENES, type Analysis } from '@shiyin/shared';
import type { AppCtx } from '../app';
import { regionForUser } from '../access';
import { audit } from '../audit';
import { requireReviewer, requireUser } from '../auth/session';
import { CURRENT } from './batches';
import { isUniqueViolation } from '../db';
import { isIntId } from '../params';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const AUDIO_DUPLICATE = { error: '这段录音已经上传过（音频重复）', code: 'audio_duplicate' } as const;

interface PkgState {
  status: string;
  claimed_by: number | null;
  overdue: boolean;
}
type PkgReject = { error: string; code: 'package_lost' | 'package_submitted' };
const PKG_STATE_SQL = 'select status, claimed_by, coalesce(deadline_at < now(), false) as overdue from sy_packages where id = $1';

/** 任务包模式能不能往这个包里交录音：必须是本人领取、录制中、没超时；不行返回 409 的内容 */
function packageReject(pkg: PkgState | undefined, userId: number): PkgReject | null {
  if (!pkg || pkg.claimed_by !== userId) return { error: '这个任务包已不在你名下（超时释放或被管理员收回）', code: 'package_lost' };
  if (pkg.status === 'claimed' && pkg.overdue) return { error: '任务包已超时，不能再上传', code: 'package_lost' };
  if (pkg.status !== 'claimed') return { error: '任务包已提交，不能再改', code: 'package_submitted' };
  return null;
}

export interface UploadMeta {
  id: string;
  sentenceId: number;
  speakerId: number;
  transcript: string;
  noiseScene: string;
  clientCreatedAt: string;
  clientAnalysis: Analysis;
  device: Record<string, unknown>;
  /** 机检不过时兼职选择强制提交 */
  forced?: boolean;
}

export function recordingsRouter(ctx: AppCtx) {
  const r = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: ctx.config.maxWavBytes, files: 1, fields: 4, fieldSize: 512 * 1024 } });

  r.post('/', requireUser('admin', 'recorder'), upload.single('wav'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: '缺少录音文件' });
    let meta: UploadMeta;
    try {
      meta = JSON.parse(String(req.body?.meta ?? ''));
    } catch {
      return res.status(400).json({ error: 'meta 不是合法 JSON' });
    }
    if (!UUID_RE.test(String(meta?.id))) return res.status(400).json({ error: 'id 必须是 UUID' });
    if (!isIntId(meta.sentenceId)) return res.status(400).json({ error: 'sentenceId 不正确' });

    // 幂等：已经收过就直接返回之前的结果
    const prev = (await ctx.db.query<{ status: string }>('select status from sy_recordings where id = $1', [meta.id])).rows[0];
    if (prev) return res.json({ id: meta.id, status: prev.status, duplicate: true });

    const sentence = (await ctx.db.query<{ id: number; region_id: number; status: string; recording_id: string | null; package_id: number | null; text_dialect: string }>(
      'select id, region_id, status, recording_id, package_id, text_dialect from sy_sentences where id = $1', [Number(meta.sentenceId)],
    )).rows[0];
    if (!sentence) return res.status(404).json({ error: '句子不存在' });
    if (sentence.status === 'disabled') return res.status(409).json({ error: '这句已被管理员停用', code: 'sentence_disabled' });

    // ---- 谁能交、算哪个发音人 ----
    let speakerId: number;
    let regionId: number;
    const isPackage = sentence.package_id !== null;
    if (isPackage) {
      // 众包模式：只有领了这个任务包的兼职能交；发音人就是他本人在这个区县的编号
      // 这里先查一遍，不行就早点拒收（不用写文件）；事务里还会再核对一次
      const pkg = (await ctx.db.query<PkgState>(PKG_STATE_SQL, [sentence.package_id])).rows[0];
      const bad = packageReject(pkg, req.user!.id);
      if (bad) return res.status(409).json(bad);
      const sp = (await ctx.db.query<{ id: number }>('select id from sy_speakers where user_id = $1 and region_id = $2', [req.user!.id, sentence.region_id])).rows[0];
      if (!sp) return res.status(409).json({ error: '找不到你的发音人档案，请重新领取任务包', code: 'no_speaker' });
      speakerId = sp.id;
      regionId = sentence.region_id;
    } else {
      const region = await regionForUser(ctx.db, req, sentence.region_id);
      if (!region) return res.status(404).json({ error: '区县不存在或不在你的负责范围' });
      const speaker = !isIntId(meta.speakerId) ? undefined
        : (await ctx.db.query<{ id: number }>('select id from sy_speakers where id = $1 and region_id = $2', [Number(meta.speakerId), region.id])).rows[0];
      if (!speaker) return res.status(400).json({ error: '发音人不属于这个区县' });
      if (sentence.status === 'done') return res.status(409).json({ error: '这句已经有人录过了，这条不再上传', code: 'sentence_done' });
      speakerId = speaker.id;
      regionId = region.id;
    }

    const transcript = isPackage ? sentence.text_dialect : String(meta.transcript ?? '');
    const textIssues = isPackage ? [] : lintTranscript(transcript);
    if (hasTextErrors(textIssues)) return res.status(400).json({ error: `转写不规范：${textIssues.find((i) => i.level === 'error')!.message}`, code: 'bad_text' });
    if (!NOISE_SCENES.includes(meta.noiseScene as (typeof NOISE_SCENES)[number])) return res.status(400).json({ error: '请选择噪音场景' });

    const bytes = new Uint8Array(req.file.buffer.buffer, req.file.buffer.byteOffset, req.file.buffer.byteLength);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // 测试环境可关掉音频重复拒收（假麦克风会录出完全相同的音频）；库里 sha256 唯一，所以加上录音 id 区分
    const shaKey = ctx.config.skipAudioDedup ? `${sha256}:${meta.id}` : sha256;
    if (!ctx.config.skipAudioDedup) {
      const same = (await ctx.db.query<{ id: string; status: string }>('select id, status from sy_recordings where sha256 = $1', [sha256])).rows[0];
      // 查到的就是这条录音自己（并发重传、前面的幂等检查之后刚落库），按重传处理，不算音频重复
      if (same?.id === meta.id) return res.json({ id: meta.id, status: same.status, duplicate: true });
      if (same) return res.status(409).json(AUDIO_DUPLICATE);
    }

    let analysis: Analysis;
    try {
      const wav = decodeWav(bytes);
      const cfg = DEFAULT_QC_CONFIG;
      if (!wav.isPcm || wav.sampleRate !== cfg.targetSampleRate || wav.bitsPerSample !== 16 || wav.channels !== 1) {
        return res.status(400).json({ error: `录音格式不对（${wav.sampleRate}Hz/${wav.bitsPerSample}bit/${wav.channels}声道），请刷新页面后重录`, code: 'bad_format' });
      }
      analysis = analyze(wav.samples, wav.sampleRate);
    } catch (err) {
      return res.status(400).json({ error: `录音文件无法解析：${(err as Error).message}`, code: 'bad_wav' });
    }
    const passed = !analysis.issues.some((i) => i.level === 'block');
    // 机检不过：兼职可以选择强制提交（任务包模式），记为有效但打上 forced 标记
    // 没有说话声、出现纯数字静音（麦克风被收回）的录音没有任何用处，不允许强制提交
    const unusable = analysis.issues.some((i) => i.code === 'no_voice' || i.code === 'digital_silence');
    if (meta.forced === true && unusable) return res.status(400).json({ error: '这条录音没有有效声音，不能强制提交，请重录', code: 'unusable' });
    const forced = !passed && isPackage && meta.forced === true;
    const accepted = passed || forced;
    const status = accepted ? 'pending_review' : 'machine_failed';
    const key = `recordings/${regionId}/${meta.id}.wav`;
    // 客户端时间非法（解析不出、离谱的年份）就用服务器当前时间，不能让 toISOString 抛错变成 500
    const created = new Date(meta.clientCreatedAt || Date.now());
    const year = created.getUTCFullYear();
    const clientCreatedAt = Number.isNaN(created.getTime()) || year < 2000 || year > 2100 ? new Date().toISOString() : created.toISOString();
    // 先写文件再入库：入库成功就一定有文件。事务被拒或出错时把这次写的文件删掉，免得留下孤儿文件
    await ctx.store.put(key, bytes);
    // 只有库里没有这个 id 的录音时才删：同一 id 并发重传时，文件属于已经入库的那一条
    const dropFile = async () => {
      const kept = (await ctx.db.query('select 1 from sy_recordings where id = $1', [meta.id]).catch(() => ({ rowCount: 1 }))).rowCount;
      if (!kept) await ctx.store.delete(key).catch((err) => console.error('[recordings] 删除孤儿文件失败', key, err));
    };

    type TxResult = 'ok' | 'sentence_done' | 'sentence_disabled' | { reject: PkgReject };
    let result: TxResult;
    try {
      // SQLite 没有 for update：db.tx 是 BEGIN IMMEDIATE 写事务，进程内又只有一个连接、事务排队执行，
      // 事务里读到的状态到提交前不会被别人改，直接在事务里复核即可
      result = await ctx.db.tx(async (q): Promise<TxResult> => {
        if (isPackage) {
          // 再核对一次任务包：领取人、状态、是否超时。防止检查之后包被释放 / 收回 / 提交了还写进来
          const pkg = (await q.query<PkgState>(PKG_STATE_SQL, [sentence.package_id])).rows[0];
          const bad = packageReject(pkg, req.user!.id);
          if (bad) return { reject: bad };
        }
        // 防止两条录音同时把同一句标成完成（事务串行执行，这里读到的就是最新状态）
        const s = (await q.query<{ status: string; recording_id: string | null }>('select status, recording_id from sy_sentences where id = $1', [sentence.id])).rows[0];
        if (s.status === 'disabled') return 'sentence_disabled';
        if (accepted && s.status === 'done' && !isPackage) return 'sentence_done';
        await q.query(
          `insert into sy_recordings(id, sentence_id, speaker_id, region_id, recorder_id, storage_key, sha256, bytes, duration_sec, voice_sec,
                                  transcript, noise_scene, status, client_analysis, server_analysis, device, client_created_at, forced, package_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
          [meta.id, sentence.id, speakerId, regionId, req.user!.id, key, shaKey, bytes.byteLength, analysis.durationSec, analysis.voiceSec,
            transcript, meta.noiseScene, status, JSON.stringify(meta.clientAnalysis ?? null), JSON.stringify(analysis),
            JSON.stringify(meta.device ?? {}), clientCreatedAt, forced, sentence.package_id],
        );
        if (accepted) {
          // 重录：旧的那条作废，以新录的为准
          if (s.recording_id) await q.query(`update sy_recordings set status = 'superseded' where id = $1 and status in ('pending_review', 'approved')`, [s.recording_id]);
          await q.query(`update sy_sentences set status = 'done', recording_id = $2, lease_until = null where id = $1`, [sentence.id, meta.id]);
        } else if (!isPackage && s.status === 'assigned') {
          // 旧的句子池模式：机检没过，句子放回池子
          await q.query(`update sy_sentences set status = 'available', assigned_speaker_id = null, assigned_user_id = null, lease_until = null where id = $1`, [sentence.id]);
        }
        return 'ok';
      });
    } catch (err) {
      await dropFile();
      // 撞唯一约束（SQLite 的主键 / UNIQUE 冲突）：同一 id 并发重传撞主键，或同一段音频并发提交撞 sha256
      if (isUniqueViolation(err)) {
        const same = (await ctx.db.query<{ status: string }>('select status from sy_recordings where id = $1', [meta.id])).rows[0];
        if (same) return res.json({ id: meta.id, status: same.status, duplicate: true });
        return res.status(409).json(AUDIO_DUPLICATE);
      }
      throw err;
    }
    if (result !== 'ok') await dropFile();
    if (result === 'sentence_disabled') return res.status(409).json({ error: '这句已被管理员停用', code: 'sentence_disabled' });
    if (result === 'sentence_done') return res.status(409).json({ error: '这句已经有人录过了，这条不再上传', code: 'sentence_done' });
    if (typeof result === 'object') return res.status(409).json(result.reject);
    if (!passed) await audit(ctx.db, req.user!.id, forced ? 'recording_forced' : 'recording_machine_failed', meta.id, analysis.issues.map((i) => i.code));
    res.json({ id: meta.id, status, forced, issues: analysis.issues });
  });

  /**
   * 语音明细（管理员、审核员，含开了审核权限的兼职）：按批次、区县、任务包、兼职、组织、状态、日期等筛选，服务端分页。
   * status：current = 有效（机检通过 + 强制提交，含待审核和已通过）；all = 全部；其余为具体状态。
   */
  r.get('/', requireReviewer(), async (req, res) => {
    const qs = req.query as Record<string, string | undefined>;
    const int = (v: string | undefined) => (v && /^[0-9]+$/.test(v) ? Number(v) : null);
    const page = Math.max(1, int(qs.page) ?? 1);
    const size = [20, 50, 100].includes(int(qs.size) ?? 0) ? int(qs.size)! : 50;
    const params: unknown[] = [];
    const cond: string[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      cond.push(sql.replace('?', `$${params.length}`));
    };
    if (int(qs.batchId) !== null) add('s.batch_id = ?', int(qs.batchId));
    if (int(qs.regionId) !== null) add('c.region_id = ?', int(qs.regionId));
    if (int(qs.packageId) !== null) add('c.package_id = ?', int(qs.packageId));
    if (int(qs.recorderId) !== null) add('c.recorder_id = ?', int(qs.recorderId));
    if (int(qs.orgId) !== null) add('u.org_id = ?', int(qs.orgId));
    const status = qs.status || 'current';
    if (status === 'current') cond.push(`c.status in ${CURRENT}`);
    else if (status !== 'all') add('c.status = ?', status);
    if (qs.packageStatus) add('k.status = ?', qs.packageStatus);
    if (qs.forced === '1') cond.push('c.forced');
    if (qs.forced === '0') cond.push('not c.forced');
    if (qs.exported === '1') cond.push('c.exported_at is not null');
    if (qs.exported === '0') cond.push('c.exported_at is null');
    // 日期按北京时间：换算成 UTC 时间点再比（库里存的是 ISO UTC 文本）
    const bj = (d: string, plusDays = 0) => new Date(Date.parse(`${d}T00:00:00+08:00`) + plusDays * 86400_000).toISOString();
    if (qs.from && /^\d{4}-\d{2}-\d{2}$/.test(qs.from) && !Number.isNaN(Date.parse(qs.from))) add('c.created_at >= ?', bj(qs.from));
    if (qs.to && /^\d{4}-\d{2}-\d{2}$/.test(qs.to) && !Number.isNaN(Date.parse(qs.to))) add('c.created_at < ?', bj(qs.to, 1));
    const kw = (qs.q ?? '').trim();
    // SQLite 的 like 对英文字母本身不区分大小写；\ 作转义符
    if (kw) add(`(s.text_dialect like ? escape '\\' or u.display_name like $${params.length + 1} escape '\\' or u.phone like $${params.length + 1} escape '\\')`, `%${kw.replace(/[%_\\]/g, '\\$&')}%`);
    const where = cond.length ? cond.join(' and ') : 'true';
    const from = `sy_recordings c join sy_sentences s on s.id = c.sentence_id join sy_users u on u.id = c.recorder_id
      left join sy_packages k on k.id = c.package_id left join sy_batches b on b.id = s.batch_id`;
    const order = qs.sort === 'duration' ? 'c.duration_sec desc' : qs.sort === 'old' ? 'c.created_at' : 'c.created_at desc';
    const rows = await ctx.db.query(
      `select c.id, c.region_id as "regionId", c.status, c.voice_sec as "voiceSec", c.duration_sec as "durationSec", c.transcript,
              c.noise_scene as "noiseScene", c.created_at as "createdAt", c.exported_at as "exportedAt", c.forced,
              s.seq, s.line_no as "lineNo", s.text_dialect as "textDialect", s.text_mandarin as "textMandarin",
              p.code as "speakerCode", p.gender, p.age, u.id as "recorderId", u.display_name as "recorderName", o.name as "orgName",
              g.city, g.county, b.id as "batchId", b.name as "batchName", k.id as "packageId", k.seq as "packageSeq", k.status as "packageStatus",
              c.server_analysis -> 'issues' as issues
         from ${from} join sy_speakers p on p.id = c.speaker_id join sy_regions g on g.id = c.region_id left join sy_organizations o on o.id = u.org_id
        where ${where} order by ${order}, c.id limit ${size} offset ${(page - 1) * size}`,
      params,
    );
    const sum = (await ctx.db.query<{ n: number; durationSec: number; voiceSec: number; forced: number }>(
      `select count(*) as n, coalesce(sum(c.duration_sec), 0) as "durationSec", coalesce(sum(c.voice_sec), 0) as "voiceSec",
              count(*) filter (where c.forced) as forced
         from ${from} where ${where}`,
      params,
    )).rows[0];
    res.json({ items: rows.rows, total: sum.n, page, size, sums: { durationSec: sum.durationSec, voiceSec: sum.voiceSec, forced: sum.forced } });
  });

  /** 筛选项：批次、组织、区县（选了批次时只列这个批次的区县）、任务包 */
  r.get('/filters', requireReviewer(), async (req, res) => {
    const batchId = req.query.batchId && /^[0-9]+$/.test(String(req.query.batchId)) ? Number(req.query.batchId) : null;
    const regionId = req.query.regionId && /^[0-9]+$/.test(String(req.query.regionId)) ? Number(req.query.regionId) : null;
    const [batches, orgs, regions, packages] = await Promise.all([
      ctx.db.query('select id, name from sy_batches order by id desc'),
      ctx.db.query('select id, name from sy_organizations order by name'),
      ctx.db.query(
        `select distinct g.id, g.province, g.city, g.county from sy_regions g join sy_packages k on k.region_id = g.id
          where ($1 is null or k.batch_id = $1) order by g.province, g.city, g.county`, [batchId],
      ),
      batchId && regionId
        ? ctx.db.query('select id, seq, status from sy_packages where batch_id = $1 and region_id = $2 order by seq', [batchId, regionId])
        : Promise.resolve({ rows: [] }),
    ]);
    res.json({ batches: batches.rows, orgs: orgs.rows, regions: regions.rows, packages: packages.rows });
  });

  /** 回放：管理员、审核员（qc）、开了审核权限的兼职可听全部；普通兼职只能听自己录的 */
  r.get('/:id/audio', requireUser('admin', 'qc', 'recorder'), async (req, res) => {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "id 格式不正确" });
    const row = (await ctx.db.query<{ storage_key: string; recorder_id: number }>('select storage_key, recorder_id from sy_recordings where id = $1', [id])).rows[0];
    if (!row || (!req.user!.canReview && row.recorder_id !== req.user!.id)) return res.status(404).json({ error: '录音不存在' });
    const f = await ctx.store.get(row.storage_key);
    if (!f) return res.status(404).json({ error: '录音文件丢失' });
    res.setHeader('content-type', 'audio/wav');
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('cache-control', 'private, max-age=3600');
    // 支持 Range：浏览器播放器拖动进度条、跳到某处要用（单条录音只有几百 KB，读进内存再切）
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? '').trim());
    if (!m || (!m[1] && !m[2])) {
      res.setHeader('content-length', String(f.size));
      return void f.stream.pipe(res);
    }
    const chunks: Buffer[] = [];
    for await (const c of f.stream) chunks.push(Buffer.from(c as Buffer));
    const buf = Buffer.concat(chunks);
    const size = buf.length;
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.setHeader('content-range', `bytes */${size}`);
      return void res.status(416).end();
    }
    start = Math.max(0, start);
    end = Math.max(start, end);
    res.status(206);
    res.setHeader('content-range', `bytes ${start}-${end}/${size}`);
    res.setHeader('content-length', String(end - start + 1));
    res.end(buf.subarray(start, end + 1));
  });

  return r;
}
