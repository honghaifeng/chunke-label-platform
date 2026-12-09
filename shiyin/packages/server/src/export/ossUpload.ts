/**
 * 交付包上传到甲方 OSS：把生成好的 zip 逐个文件（不解压到磁盘）传到
 *   oss://{bucket}/{prefix}source_{供应商}/{阶段}/ds_{日期}/...
 * - 甲方要求原始文件，不收压缩包；
 * - 一个日期分区目录只传一个交付包：同一天的第二个增量包会把前一个包的区县 metadata、省市 dataset_info 覆盖成只有自己那部分；
 * - 包里所有文件都必须在本次日期分区目录下（发音人信息表在 source_xxx/其它文件/，不随包上传）；
 * - 每个文件边传边核对长度、CRC32（zip 目录里记的）和 OSS 返回的 MD5，并把 CRC 写进对象元数据；
 *   OSS 上已有、大小和 CRC 都一致的（只可能是我们之前传的同一内容）才跳过，所以失败后“继续上传”只补没传完的；
 * - 每个文件失败重试 3 次；权限 / 密钥错误直接停；
 * - 同一时间只跑一个上传任务（单进程，内存里同步占位）；正在上传的包不能作废、不会被清理。
 */
import { stat } from 'node:fs/promises';
import type { AppCtx } from '../app';
import { logLine } from '../log';
import { contentTypeOf, crcHex, ossConfigured, ossHead, ossList, ossPut, OssError } from '../oss';
import { DS_RE } from './batchAudio';
import { exportZipPath } from './cleanup';
import { listZip, openZipEntry, type ZipEntry } from './zipRead';

const CONCURRENCY = 6;
const RETRIES = 3;
/** 正在上传的导出 id（同步占位：两个请求同时进来只有一个能开始） */
let running: number | null = null;
/** 正在作废的导出 id：作废过程中不能开始上传 */
const voiding = new Set<number>();

export const ossUploadRunning = () => running;

/** 作废开始前调用（同步）：正在上传返回 false；否则占住，作废完 endVoid */
export function beginVoid(id: number): boolean {
  if (running === id) return false;
  voiding.add(id);
  return true;
}
export const endVoid = (id: number) => void voiding.delete(id);

/** 测试里把重试等待调短 */
export const ossUploadTiming = { retryBaseMs: 2000 };

export interface OssExportRow {
  status: string;
  options: { supplier?: string; phase?: string; dsDate?: string; batchName?: string };
  purged_at: Date | null;
  oss_status: string | null;
  report: { counties?: Array<{ name: string; dir: string; audio: number; voiceSec: number }> } | null;
  audio_count: number;
  voice_sec: number;
  created_at: Date;
  created_by: string;
  oss_finished_at: Date | null;
  oss_by: string | null;
}

/** 这个导出上传到哪个目录（不含 bucket，以 / 结尾）。zip 里的文件名是 source_xxx/阶段/ds_xxx/...，接在授权前缀后面 */
export function ossTargetDir(ctx: AppCtx, o: OssExportRow['options']): string {
  return `${ctx.config.oss.prefix}source_${o.supplier}/${o.phase}/ds_${o.dsDate}/`;
}

interface Prepared {
  row: OssExportRow;
  file: string;
  entries: ZipEntry[];
  prefix: string;
}

/** 上传前的各项检查 */
async function prepare(ctx: AppCtx, id: number): Promise<{ status: number; error: string } | Prepared> {
  const c = ctx.config.oss;
  if (!ossConfigured(c)) return { status: 400, error: '服务器没有配置 OSS 上传（密钥、目录或供应商），请联系技术配置后再上传' };
  if (voiding.has(id)) return { status: 409, error: '这个包正在作废，不能上传' };
  const row = (await ctx.db.query<OssExportRow>(
    `select e.status, e.options, e.purged_at, e.oss_status, e.report, e.audio_count, e.voice_sec, e.created_at, e.oss_finished_at, u.display_name as created_by, ou.display_name as oss_by
       from sy_exports e join sy_users u on u.id = e.created_by left join sy_users ou on ou.id = e.oss_by where e.id = $1`,
    [id],
  )).rows[0];
  if (!row) return { status: 404, error: '导出任务不存在' };
  if (row.status !== 'done') return { status: 409, error: '交付包还没生成好（或已作废），不能上传' };
  if (row.purged_at) return { status: 410, error: '交付包文件已超过保留期被清理，请重新生成交付包后再上传' };
  const o = row.options;
  if (o.supplier !== c.supplier) {
    return { status: 400, error: `这个交付包的供应商目录是 source_${o.supplier}，甲方给我们的目录是 source_${c.supplier}。请把供应商改成 ${c.supplier} 重新生成交付包再上传` };
  }
  if ((o.phase !== '试录' && o.phase !== '正式') || !DS_RE.test(String(o.dsDate))) {
    return { status: 400, error: '交付包的阶段 / 日期分区不正确，不能上传' };
  }
  const prefix = ossTargetDir(ctx, o);
  // 一个日期分区只传一个包（作废的不算）
  const other = (await ctx.db.query<{ id: number }>(
    `select id from sy_exports where id <> $1 and status <> 'voided' and oss_status is not null and oss_prefix = $2 order by id limit 1`,
    [id, prefix],
  )).rows[0];
  if (other) {
    const next = await nextReworkDs(ctx, o);
    return { status: 409, error: `日期分区 ds_${o.dsDate} 已经上传过交付包 #${other.id}，同一个分区再传会把它的区县 metadata、省市 dataset_info 覆盖掉。`
      + `如果是整批返修重新提交，请把日期分区改成 ${next} 重新生成交付包再上传；如果是要更正 #${other.id}，先作废它再重新生成` };
  }
  const file = exportZipPath(ctx.config.dataDir, id);
  try {
    await stat(file);
  } catch {
    return { status: 404, error: '交付包文件丢失，请重新生成' };
  }
  let entries: ZipEntry[];
  try {
    entries = await listZip(file);
  } catch (err) {
    return { status: 500, error: `交付包读不出来：${(err as Error).message}` };
  }
  if (!entries.length) return { status: 400, error: '交付包是空的' };
  const dsDir = `source_${o.supplier}/${o.phase}/ds_${o.dsDate}/`;
  const outside = entries.find((e) => !e.name.startsWith(dsDir));
  if (outside) {
    return { status: 400, error: outside.name.includes('其它文件/')
      ? `交付包附带了发音人信息表（${outside.name}），它不在日期分区目录下，上传会覆盖之前的表。请不勾“附带发音人信息表”重新生成再上传，发音人表需要时单独发给甲方`
      : `交付包里有不在 ${dsDir} 下的文件（${outside.name}），不能上传` };
  }
  const names = new Set<string>();
  for (const e of entries) {
    if (e.name.split('/').some((p) => p === '..' || p === '.' || p === '') || /[\\\0]/.test(e.name)) return { status: 400, error: `交付包里有路径不正常的文件（${e.name}），不能上传` };
    if (names.has(e.name)) return { status: 400, error: `交付包里有重复的文件（${e.name}），不能上传` };
    names.add(e.name);
  }
  return { row, file, entries, prefix };
}

/**
 * 整批返修的下一个分区名：原日期 ds_YYYYMMDD 后面加 _N，N 取这个日期已上传过的最大 N + 1（首次返修 _1）。
 * 甲方规则：整批不通过后第 1 次返修 ds_20261209_1，第 2 次 ds_20261209_2……
 */
export async function nextReworkDs(ctx: AppCtx, o: OssExportRow['options']): Promise<string> {
  const base = String(o.dsDate).split('_')[0];
  const dir = `${ctx.config.oss.prefix}source_${o.supplier}/${o.phase}/`;
  const rows = (await ctx.db.query<{ oss_prefix: string }>(
    `select oss_prefix from sy_exports where status <> 'voided' and oss_status is not null and oss_prefix like $1`,
    [`${dir}ds_${base}%`],
  )).rows;
  let max = 0;
  for (const r of rows) {
    const m = r.oss_prefix.slice(dir.length).match(/^ds_(\d{8})(?:_(\d+))?\/$/);
    if (m && m[1] === base) max = Math.max(max, Number(m[2] ?? 0));
  }
  return `ds_${base}_${max + 1}`;
}

/** 确认上传时要输入的内容：日期分区目录名 */
const confirmWord = (o: OssExportRow['options']) => `ds_${o.dsDate}`;

/**
 * 上传前预检（确认弹窗用）：这次要传什么、传到哪，OSS 目标目录里已有什么——
 * 同名不同大小的会被覆盖；同名同大小的上传时再核对 CRC，一致跳过、不一致覆盖；目录里不是本包的文件不会动。
 */
export async function ossPreflight(ctx: AppCtx, id: number) {
  const p = await prepare(ctx, id);
  if ('error' in p) return p;
  const c = ctx.config.oss;
  const { row, entries, prefix } = p;
  const o = row.options;
  let listed: Map<string, number>;
  let truncated = false;
  try {
    const r = await ossList(c, prefix);
    listed = r.objects;
    truncated = r.truncated;
  } catch (err) {
    return { status: 502, error: `读取甲方 OSS 目录失败：${(err as Error).message}` };
  }
  let sameSize = 0;
  const overwrite: Array<{ name: string; local: number; remote: number }> = [];
  const mine = new Set<string>();
  for (const e of entries) {
    const key = c.prefix + e.name;
    mine.add(key);
    const have = listed.get(key);
    if (have === undefined) continue;
    if (have === e.size) sameSize++;
    else overwrite.push({ name: key.slice(prefix.length), local: e.size, remote: have });
  }
  const others = [...listed.keys()].filter((k) => !mine.has(k));
  return {
    exportId: id,
    batchName: o.batchName ?? '',
    createdAt: row.created_at,
    createdBy: row.created_by,
    supplier: o.supplier,
    phase: o.phase,
    dsDate: o.dsDate,
    bucket: c.bucket,
    dir: prefix,
    url: `oss://${c.bucket}/${prefix}`,
    counties: (row.report?.counties ?? []).map((x) => ({ name: x.name, dir: x.dir, audio: x.audio, voiceSec: x.voiceSec })),
    audioCount: row.audio_count,
    voiceSec: row.voice_sec,
    files: entries.length,
    wavFiles: entries.filter((e) => /\.wav$/i.test(e.name)).length,
    bytes: entries.reduce((s, e) => s + e.size, 0),
    remote: {
      existing: listed.size,
      truncated,
      sameSize,
      overwrite: overwrite.length,
      overwriteList: overwrite.slice(0, 50),
      newFiles: entries.length - sameSize - overwrite.length,
      others: others.length,
      othersSample: others.slice(0, 10).map((k) => k.slice(prefix.length)),
    },
    lastUpload: row.oss_status ? { status: row.oss_status, finishedAt: row.oss_finished_at, by: row.oss_by } : null,
    confirmWord: confirmWord(o),
  };
}

/**
 * 开始上传（后台进行）。必须带上确认：word = 日期分区目录名（ds_xxx），files = 预检时看到的文件数，
 * 防止误点、或者预检之后交付包变了。
 */
export async function startOssUpload(ctx: AppCtx, id: number, userId: number, confirm: { word?: unknown; files?: unknown }): Promise<{ status: number; error: string } | { prefix: string }> {
  // 先同步占位再做检查（中间有 await），两个请求同时进来只有一个能往下走
  if (running !== null) return { status: 409, error: running === id ? '这个包正在上传' : '已有交付包在上传，请等它完成' };
  running = id;
  let started = false;
  try {
    const p = await prepare(ctx, id);
    if ('error' in p) return p;
    const { row, file, entries, prefix } = p;
    if (String(confirm.word ?? '').trim() !== confirmWord(row.options)) return { status: 400, error: `请输入日期分区目录名 ${confirmWord(row.options)} 确认上传` };
    if (Number(confirm.files) !== entries.length) return { status: 409, error: '交付包内容和确认时看到的不一致，请关闭弹窗重新打开再确认' };
    await ctx.db.query(
      `update sy_exports set oss_status = 'running', oss_total = $2, oss_done = 0, oss_bytes = 0, oss_prefix = $3, oss_error = null, oss_by = $4,
              oss_started_at = now(), oss_finished_at = null where id = $1`,
      [id, entries.length, prefix, userId],
    );
    logLine('info', 'oss', { event: 'start', export: id, files: entries.length, bytes: entries.reduce((s, e) => s + e.size, 0), dir: prefix });
    started = true;
    void runUpload(ctx, id, file, entries)
      .catch(async (err) => {
        console.error('[oss] 上传任务异常', id, err);
        await ctx.db.query(`update sy_exports set oss_status = 'failed', oss_error = $2, oss_finished_at = now() where id = $1`, [id, `上传任务异常：${String((err as Error)?.message ?? err).slice(0, 300)}，可点“继续上传”`]).catch(() => {});
      })
      .finally(() => { running = null; });
    return { prefix };
  } finally {
    if (!started) running = null;
  }
}

const isFatal = (err: unknown) =>
  (err instanceof OssError && (err.status === 403 || err.status === 401 || err.code === 'NoSuchBucket' || err.code === 'InvalidAccessKeyId' || err.code === 'SignatureDoesNotMatch'))
  || (err as NodeJS.ErrnoException)?.code === 'ENOENT';

async function runUpload(ctx: AppCtx, id: number, file: string, entries: ZipEntry[]) {
  const c = ctx.config.oss;
  const started = Date.now();
  let done = 0;
  let skipped = 0;
  let bytes = 0;
  let fatal: Error | null = null;
  const failed: string[] = [];
  let lastWrite = 0;
  const flush = async (force = false) => {
    if (!force && Date.now() - lastWrite < 2000) return;
    lastWrite = Date.now();
    await ctx.db.query('update sy_exports set oss_done = $2, oss_bytes = $3 where id = $1', [id, done, bytes]).catch(() => {});
  };

  async function one(e: ZipEntry) {
    const key = c.prefix + e.name;
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      if (fatal) return;
      if (attempt) await new Promise((r) => setTimeout(r, ossUploadTiming.retryBaseMs * attempt));
      try {
        // 已在 OSS 上、大小和 CRC 都一致（我们之前传的同一内容）：跳过。只有大小一样不算（别人传的旧文件、改了同样字数的文本）
        const have = await ossHead(c, key);
        if (have && have.size === e.size && have.crc32 === crcHex(e.crc32)) {
          if (attempt === 0) skipped++;
          done++;
          bytes += e.size;
          return;
        }
        await ossPut(c, key, await openZipEntry(file, e), e.size, e.crc32, contentTypeOf(e.name));
        done++;
        bytes += e.size;
        return;
      } catch (err) {
        lastErr = err as Error;
        // 权限、密钥、bucket 不对，或交付包文件没了：重试没用，整个任务停下
        if (isFatal(err)) {
          fatal = (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? new Error('交付包文件已不存在（可能被清理）') : (err as Error);
          return;
        }
      }
    }
    failed.push(e.name);
    logLine('warn', 'oss', { event: 'file_failed', export: id, file: e.name, err: lastErr?.message });
  }

  let next = 0;
  const worker = async () => {
    while (!fatal && next < entries.length) {
      const e = entries[next++];
      await one(e);
      await flush();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, worker));
  await flush(true);

  const sec = Math.max(1, Math.round((Date.now() - started) / 1000));
  const fatalErr = fatal as Error | null;
  if (fatalErr || failed.length) {
    const fatalMsg = fatalErr ? fatalErr.message : '';
    const msg = fatalErr
      ? (fatalErr instanceof OssError ? `上传被 OSS 拒绝：${fatalMsg}（请检查密钥和目录权限）` : `上传中断：${fatalMsg}`)
      : `${failed.length} 个文件上传失败（如 ${failed[0]}），可点“继续上传”补传`;
    await ctx.db.query(`update sy_exports set oss_status = 'failed', oss_error = $2, oss_finished_at = now() where id = $1`, [id, msg.slice(0, 500)]);
    logLine('warn', 'oss', { event: 'failed', export: id, done, total: entries.length, failed: failed.length, sec, err: fatalMsg || undefined });
    return;
  }
  await ctx.db.query(`update sy_exports set oss_status = 'done', oss_finished_at = now() where id = $1`, [id]);
  logLine('info', 'oss', { event: 'done', export: id, files: done, skipped, bytes, sec, mbps: Math.round((bytes / 1048576 / sec) * 10) / 10 });
}

/** 服务重启时，上次没传完的上传标记为失败（已传的部分保留，继续上传会跳过） */
export async function recoverOssUploads(ctx: AppCtx) {
  await ctx.db.query(
    `update sy_exports set oss_status = 'failed', oss_error = '服务重启，上传中断，可点“继续上传”补传', oss_finished_at = now() where oss_status = 'running'`,
  );
}
