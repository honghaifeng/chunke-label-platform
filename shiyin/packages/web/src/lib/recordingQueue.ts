/**
 * 正式录音的上传队列：录完先存 IndexedDB，后台逐条上传，断网自动重试。
 * - 服务端按 id 幂等，重复上传不会存两份；
 * - 每条记下录音人（userId）和任务包（packageId），只上传当前登录账号的录音；
 *   同一部手机换了账号，上一个人没传完的录音留在本机不动，提示用原账号登录上传；
 * - 409（这句已被别人录完 / 音频重复 / 任务包已不在名下）：不再重试，从队列移除并提示；
 * - 除 408、429 以外的 4xx（格式不对、无权限、文件太大、句子不存在等）：不再自动重试，标记失败留在队列里给录音员看；
 * - 408、429、5xx、网络不通 / 超时：退避重试；
 * - 401：登录过期，暂停上传、不跳页面，等录音员重新登录。
 */
import { reactive, watch } from 'vue';
import type { Analysis } from '@shiyin/shared';
import { ApiError, postForm } from './api';
import { auth } from './auth';

export interface RecordingMeta {
  id: string;
  sentenceId: number;
  speakerId: number;
  transcript: string;
  noiseScene: string;
  clientCreatedAt: string;
  clientAnalysis: Analysis;
  device: Record<string, unknown>;
  /** 机检没过、兼职选择强制提交 */
  forced?: boolean;
  /** 仅供页面显示 */
  label: string;
}

/** 录音归属：谁录的、哪个任务包 */
export interface RecordingOwner {
  userId: number;
  packageId: number | null;
}

interface Item {
  id: string;
  meta: RecordingMeta;
  /** 新数据是 ArrayBuffer，旧版本存的是 Blob */
  wav: Blob | ArrayBuffer;
  attempts: number;
  lastError: string;
  nextTryAt: number;
  createdAt: number;
  /** 服务端明确拒收（4xx），不再自动重试 */
  failed: boolean;
  /** 录音人。旧版本存的数据没有这个字段：归给第一个尝试上传它的登录账号 */
  userId?: number | null;
  /** 所属任务包。旧数据没有 */
  packageId?: number | null;
}

const DB_NAME = 'shiyin-recordings';
const STORE = 'queue';
const RETRY = [2_000, 5_000, 15_000, 30_000, 60_000];
/** 收到这两种 409 说明整个任务包都传不了了，录音页要立即刷新 */
const PACKAGE_GONE = new Set(['package_lost', 'package_submitted']);

export const recQueue = reactive({
  /** 当前账号待上传（不含已被拒收的） */
  pending: 0,
  failed: [] as Array<{ id: string; label: string; error: string }>,
  /** 本机其他账号还没传完的录音条数 */
  otherAccounts: 0,
  notices: [] as string[],
  uploading: false,
  /** 本轮上传进度：正在传第 current 条，共 total 条 */
  progress: null as { current: number; total: number } | null,
  /** 等待重试的录音里最近一次失败的原因（没有则为空） */
  retryError: '',
  online: navigator.onLine,
  needLogin: false,
  uploaded: 0,
  /** 被服务端拒收（409：超时释放、句子已被录、音频重复）而移出队列的条数；页面据此把这句恢复成“未录” */
  dropped: 0,
  /** 收到 package_lost / package_submitted 时加一，录音页据此立即刷新任务包 */
  packageAlert: 0,
  /** 最近一次被判定“已不在名下 / 已提交”的任务包（旧数据没有包号时为 null） */
  lostPackageId: null as number | null,
  /** 本地存储（IndexedDB）读不出来：录音改为直接上传，不能离线暂存 */
  storageBroken: false,
  /** 本地存不进、直接传到服务器的条数 */
  direct: 0,
});

/**
 * 本地数据库连接。华为浏览器、微信内置浏览器里连接会被系统悄悄关掉（切后台、内存紧张），
 * 旧代码一直用最早打开的连接，一断就每句都“保存失败”直到刷新页面。这里：
 *   - 连接关闭 / 版本变更 / 打开失败时丢掉缓存，下次重新打开；
 *   - 打开超过 5 秒没反应（个别 WebView 会卡住）按失败处理；
 *   - 每次读写失败自动重开连接再试一次。
 */
let dbp: Promise<IDBDatabase> | null = null;
function db() {
  dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DOMException('打开本地存储超时', 'TimeoutError')), 5_000);
    let r: IDBOpenDBRequest;
    try {
      r = indexedDB.open(DB_NAME, 1);
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => {
      clearTimeout(timer);
      const d = r.result;
      d.onclose = () => (dbp = null);
      d.onversionchange = () => {
        d.close();
        dbp = null;
      };
      resolve(d);
    };
    r.onerror = () => {
      clearTimeout(timer);
      reject(r.error);
    };
    r.onblocked = () => {
      clearTimeout(timer);
      reject(new DOMException('本地存储被占用', 'BlockedError'));
    };
  }).catch((err) => {
    dbp = null;
    throw err;
  });
  return dbp;
}
async function txOnce<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    let result: T;
    req.onsuccess = () => (result = req.result);
    req.onerror = () => reject(req.error);
    // 写入以事务提交为准（华为等浏览器请求成功但事务被中止时，录音其实没存上）
    t.oncomplete = () => resolve(result);
    t.onabort = () => reject(t.error ?? req.error ?? new DOMException('本地存储写入被中止', 'AbortError'));
    t.onerror = () => reject(t.error ?? req.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  try {
    return await txOnce(mode, fn);
  } catch {
    // 连接可能已失效：丢掉重开，再试一次
    dbp?.then((d) => d.close()).catch(() => {});
    dbp = null;
    return txOnce(mode, fn);
  }
}
/** 读不出来（本地存储整个不可用）时当作空队列，页面照常能录、录音走直接上传 */
async function all(): Promise<Item[]> {
  try {
    const items = await tx<Item[]>('readonly', (s) => s.getAll() as IDBRequest<Item[]>);
    recQueue.storageBroken = false;
    return items;
  } catch (err) {
    recQueue.storageBroken = true;
    reportClientError('idb_read', err);
    return [];
  }
}
async function getOne(id: string): Promise<Item | undefined> {
  try {
    return await tx<Item | undefined>('readonly', (s) => s.get(id) as IDBRequest<Item | undefined>);
  } catch (err) {
    reportClientError('idb_read', err);
    return undefined;
  }
}
const put = (i: Item) => tx('readwrite', (s) => s.put(i));
const del = (id: string) => tx('readwrite', (s) => s.delete(id));

/** 录音字节：新数据存 ArrayBuffer（部分浏览器不让往本地数据库里存 Blob），旧数据是 Blob，两种都能读 */
const toBlob = (w: Blob | ArrayBuffer) => (w instanceof Blob ? w : new Blob([w], { type: 'audio/wav' }));
const toBuffer = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

/** 错误名（给兼职看、截图反馈用），如 InvalidStateError、QuotaExceededError */
export function errName(err: unknown): string {
  if (err instanceof DOMException || err instanceof Error) return err.name && err.name !== 'Error' ? err.name : err.message.slice(0, 40);
  return String(err).slice(0, 40);
}

/** 页面切到后台的次数、最近一次在后台待了多久（华为 / 微信切后台后最容易出问题） */
const bg = { hidden: 0, lastHiddenAt: 0, lastHiddenSec: 0 };
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    bg.hidden++;
    bg.lastHiddenAt = Date.now();
  } else if (bg.lastHiddenAt) {
    bg.lastHiddenSec = Math.round((Date.now() - bg.lastHiddenAt) / 1000);
  }
});

/** 诊断用的环境参数：屏幕、内存、网络、存储、页面状态、队列状态。拿不到的项就不填 */
async function clientEnv(): Promise<Record<string, string | number | boolean | null>> {
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean; type?: string };
  };
  const c = nav.connection;
  const persisted = await navigator.storage?.persisted?.().catch(() => null);
  return {
    screen: `${screen.width}x${screen.height}@${window.devicePixelRatio}`,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    memGB: nav.deviceMemory ?? null,
    cpu: navigator.hardwareConcurrency ?? null,
    net: c ? [c.type, c.effectiveType].filter(Boolean).join('/') || null : null,
    downlink: c?.downlink ?? null,
    rtt: c?.rtt ?? null,
    saveData: c?.saveData ?? null,
    lang: navigator.language,
    visible: document.visibilityState,
    pageSec: Math.round(performance.now() / 1000),
    bgCount: bg.hidden,
    lastBgSec: bg.lastHiddenSec || null,
    persisted: persisted ?? null,
    idb: typeof indexedDB !== 'undefined',
    cookie: navigator.cookieEnabled,
    pending: recQueue.pending,
    direct: recQueue.direct,
    storageBroken: recQueue.storageBroken,
    uploaded: recQueue.uploaded,
  };
}

/**
 * 把手机端的错误（存储、麦克风、录音处理、页面脚本）报给后台：审计“client_error”，服务器日志 [client-error]，
 * 带浏览器、机型和上面的环境参数，用来排查哪些机型、浏览器出问题。
 * 每种错误每次打开页面最多报 5 次；报不上去就算了，不影响录音。
 */
const reported = new Map<string, number>();
export function reportClientError(kind: string, err: unknown) {
  const n = reported.get(kind) ?? 0;
  // 读不出来会每 5 秒重试一次，报 2 次就够了
  if (n >= (kind === 'idb_read' ? 2 : 5) || auth.user?.id == null) return;
  reported.set(kind, n + 1);
  const e = err as { name?: string; message?: string } | null;
  void (async () => {
    const est = await navigator.storage?.estimate?.().catch(() => null);
    const env = await clientEnv().catch(() => ({}));
    await fetch('/api/w/client-error', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shiyin': '1' },
      body: JSON.stringify({
        kind, name: e?.name ?? '', message: String(e?.message ?? err ?? '').slice(0, 300), ua: navigator.userAgent,
        usage: est?.usage ?? null, quota: est?.quota ?? null, online: navigator.onLine, path: location.pathname, env,
      }),
    });
  })().catch(() => {});
}

const currentUid = () => auth.user?.id ?? null;
/** 属于这个账号（没有 userId 的旧数据也算，第一次上传时归属） */
const isMine = (i: Item, uid: number | null) => uid !== null && (i.userId == null || i.userId === uid);
/** 按入队时间排序，同一毫秒再按 id，保证结果确定 */
const byTime = (a: Item, b: Item) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 正在上传的那一条（入队去重时不能删它） */
let uploadingId: string | null = null;

function pushNotice(text: string) {
  if (!recQueue.notices.includes(text)) recQueue.notices.push(text);
}

async function refresh() {
  const items = await all();
  const uid = currentUid();
  const mine = items.filter((i) => isMine(i, uid));
  const waiting = mine.filter((i) => !i.failed);
  recQueue.pending = waiting.length;
  recQueue.failed = mine.filter((i) => i.failed).sort(byTime).map((i) => ({ id: i.id, label: i.meta.label, error: i.lastError }));
  recQueue.otherAccounts = items.filter((i) => i.userId != null && i.userId !== uid).length;
  // 最近一次出错的那条的原因
  const lastErr = waiting.filter((i) => i.lastError).sort((a, b) => b.nextTryAt - a.nextTryAt)[0];
  recQueue.retryError = lastErr?.lastError ?? '';
}

/**
 * 保存一条录音：先存本地队列（后台上传、断网可重试）；本地存不进（华为浏览器、微信内置浏览器常见）就直接传到服务器。
 * 返回 'queued'（进了本地队列）或 'direct'（已直接上传成功）。两种都失败才抛错，页面提示再点一次。
 */
export async function enqueueRecording(meta: RecordingMeta, wav: Uint8Array, owner: RecordingOwner): Promise<'queued' | 'direct'> {
  // 深拷贝成纯数据：页面传进来的对象可能带 Vue 响应式代理，IndexedDB 无法克隆代理
  const plain: RecordingMeta = JSON.parse(JSON.stringify(meta));
  try {
    // 同一句重录：删掉还没上传、也不在上传中的旧录音，免得旧的再传一遍
    const stale = (await all()).filter(
      (i) => i.meta.sentenceId === meta.sentenceId && i.id !== meta.id && i.id !== uploadingId && (i.userId == null || i.userId === owner.userId),
    );
    for (const i of stale) await del(i.id);
    await put({
      id: meta.id, meta: plain, wav: toBuffer(wav),
      attempts: 0, lastError: '', nextTryAt: 0, createdAt: Date.now(), failed: false,
      userId: owner.userId, packageId: owner.packageId,
    });
  } catch (err) {
    reportClientError('idb_write', err);
    await uploadDirect(plain, wav, err);
    recQueue.direct++;
    return 'direct';
  }
  await refresh();
  void drainRecordings();
  return 'queued';
}

/** 本地存不进时直接上传。失败抛出给兼职看的错误（带本地存储的错误名，便于反馈） */
async function uploadDirect(meta: RecordingMeta, wav: Uint8Array, storageErr: unknown) {
  const { label: _l, ...m } = meta;
  const form = new FormData();
  form.append('meta', JSON.stringify(m));
  form.append('wav', new Blob([toBuffer(wav)], { type: 'audio/wav' }), `${meta.id}.wav`);
  try {
    await postForm('/api/recordings', form, { noAuthRedirect: true });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      recQueue.needLogin = true;
      throw new Error('登录已过期，请重新登录后再点提交');
    }
    if (err instanceof ApiError && err.status === 409) throw new Error(err.message);
    reportClientError('direct_upload', err);
    throw new Error(`手机存不下这条录音（${errName(storageErr)}），直接上传也没成功（${err instanceof ApiError ? err.message : '网络不通'}）`);
  }
}

/** 当前账号还没传上去的录音：sentenceId → 是否强制提交（页面据此显示“已录待上传”）。同一句有多条时取最新的一条 */
export async function pendingBySentence(): Promise<Map<number, { forced: boolean; failed: boolean }>> {
  const uid = currentUid();
  const mine = (await all()).filter((i) => isMine(i, uid)).sort(byTime);
  const map = new Map<number, { forced: boolean; failed: boolean }>();
  for (const i of mine) map.set(i.meta.sentenceId, { forced: !!i.meta.forced, failed: i.failed });
  return map;
}

/** 当前账号还没传上去的录音对应的句子（取新句子时告诉服务端别再给这些） */
export async function pendingSentenceIds(): Promise<number[]> {
  const uid = currentUid();
  return (await all()).filter((i) => isMine(i, uid)).map((i) => i.meta.sentenceId);
}

/** 某个账号在本机还有多少条没传上去（退出登录前确认用；没有归属的旧数据也算上） */
export async function pendingCountFor(userId: number): Promise<number> {
  return (await all()).filter((i) => isMine(i, userId)).length;
}

/**
 * 兼职放弃任务包后，清掉队列里这个包的录音（服务端已经作废，传了也会被拒）。
 * 旧数据没有 packageId，按句子 id 匹配。
 */
export async function removeByPackage(packageId: number, sentenceIds: number[]) {
  const uid = currentUid();
  const sids = new Set(sentenceIds);
  const hit = (await all()).filter((i) => isMine(i, uid) && (i.packageId === packageId || (i.packageId == null && sids.has(i.meta.sentenceId))));
  for (const i of hit) await del(i.id);
  await refresh();
}

export async function removeFailed(id: string) {
  await del(id);
  await refresh();
}

/** 4xx 拒收原因 */
function rejectReason(err: ApiError): string {
  if (err.status === 413) return '录音文件太大，服务器拒收';
  if (err.status === 403) return `没有权限（${err.message}）`;
  return err.message;
}

let draining = false;
export async function drainRecordings(force = false) {
  if (draining) return;
  const uid = currentUid();
  // 没登录不传；登录过期时只有手动“立即上传”或重新登录后才再试，免得每 5 秒白传一遍整段音频
  if (uid === null || (recQueue.needLogin && !force)) return;
  draining = true;
  recQueue.uploading = true;
  try {
    const now = Date.now();
    const due = (await all()).filter((i) => !i.failed && isMine(i, uid) && (force || i.nextTryAt <= now)).sort(byTime);
    for (let k = 0; k < due.length; k++) {
      // 中途换了账号：停下，剩下的留给原账号
      if (currentUid() !== uid) break;
      // 重新读一遍：排队期间可能已被重录替换、被放弃任务包清理
      const item = await getOne(due[k].id);
      if (!item || item.failed) continue;
      if (item.userId == null) {
        item.userId = uid;
        await put(item);
      }
      recQueue.progress = { current: k + 1, total: due.length };
      const { label: _l, ...meta } = item.meta;
      const form = new FormData();
      form.append('meta', JSON.stringify(meta));
      form.append('wav', toBlob(item.wav), `${item.id}.wav`);
      uploadingId = item.id;
      try {
        await postForm('/api/recordings', form, { noAuthRedirect: true });
        await del(item.id);
        recQueue.uploaded++;
        recQueue.needLogin = false;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          recQueue.needLogin = true;
          break;
        }
        if (err instanceof ApiError && err.status === 409) {
          await del(item.id);
          recQueue.dropped++;
          if (err.code && PACKAGE_GONE.has(err.code)) {
            // 整个任务包都传不了了：同包的其他录音一并移出，通知录音页刷新
            if (item.packageId != null) {
              for (const o of await all()) if (o.packageId === item.packageId && isMine(o, uid)) await del(o.id);
            }
            pushNotice(`${item.meta.label}：${err.message}（这个任务包里没传上去的录音已一并移出队列）`);
            recQueue.lostPackageId = item.packageId ?? null;
            recQueue.packageAlert++;
          } else {
            pushNotice(`${item.meta.label}：${err.message}`);
          }
          continue;
        }
        item.attempts++;
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          // 服务端明确拒收，重试也没用
          item.failed = true;
          item.lastError = rejectReason(err);
        } else {
          item.lastError =
            err instanceof ApiError
              ? err.status === 408 || err.status === 429 ? '服务器繁忙，稍后自动重试' : `服务器暂时出错（${err.status}），稍后自动重试`
              : '网络不通，稍后自动重试';
          item.nextTryAt = Date.now() + RETRY[Math.min(item.attempts - 1, RETRY.length - 1)];
        }
        // 上传期间这条可能已被重录替换掉，被删了就不再写回
        if (await getOne(item.id)) await put(item);
      } finally {
        uploadingId = null;
      }
    }
  } finally {
    draining = false;
    recQueue.uploading = false;
    recQueue.progress = null;
    await refresh();
  }
}

let started = false;
export function startRecordingQueue() {
  if (started) return;
  started = true;
  void refresh().then(() => drainRecordings());
  window.addEventListener('online', () => {
    recQueue.online = true;
    void drainRecordings(true);
  });
  window.addEventListener('offline', () => (recQueue.online = false));
  // 页面脚本报错也报给后台（每种每次打开页面最多 5 条）
  window.addEventListener('error', (e) => reportClientError('js_error', e.error ?? new Error(`${e.message} @${e.filename}:${e.lineno}`)));
  window.addEventListener('unhandledrejection', (e) => reportClientError('js_rejection', e.reason));
  // 申请持久存储，减少浏览器清理本地录音（不支持或被拒绝都没关系）
  void navigator.storage?.persist?.().catch(() => false);
  // 换账号 / 重新登录：重算“我的”和“别人的”，并立即上传
  watch(
    () => auth.user?.id ?? null,
    (uid) => {
      if (uid !== null) recQueue.needLogin = false;
      void refresh().then(() => drainRecordings(true));
    },
  );
  setInterval(() => void drainRecordings(), 5_000);
}
