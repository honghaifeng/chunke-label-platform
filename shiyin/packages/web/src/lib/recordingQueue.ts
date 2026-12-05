/**
 * 正式录音的上传队列：录完先存 IndexedDB，后台逐条上传，断网自动重试。
 * - 服务端按 id 幂等，重复上传不会存两份；
 * - 409（这句已被别人录完 / 音频重复）：不再重试，从队列移除并提示；
 * - 400（格式、文本不合规）：不再自动重试，标记失败留在队列里给录音员看；
 * - 401：登录过期，暂停，等重新登录。
 */
import { reactive } from 'vue';
import type { Analysis } from '@shiyin/shared';
import { ApiError, postForm } from './api';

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

interface Item {
  id: string;
  meta: RecordingMeta;
  wav: Blob;
  attempts: number;
  lastError: string;
  nextTryAt: number;
  createdAt: number;
  /** 服务端明确拒收（400），不再自动重试 */
  failed: boolean;
}

const DB_NAME = 'shiyin-recordings';
const STORE = 'queue';
const RETRY = [2_000, 5_000, 15_000, 30_000, 60_000];

export const recQueue = reactive({
  pending: 0,
  failed: [] as Array<{ id: string; label: string; error: string }>,
  notices: [] as string[],
  uploading: false,
  online: navigator.onLine,
  needLogin: false,
  uploaded: 0,
  /** 被服务端拒收（409：超时释放、句子已被录、音频重复）而移出队列的条数；页面据此把这句恢复成“未录” */
  dropped: 0,
});

let dbp: Promise<IDBDatabase> | null = null;
function db() {
  dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const req = fn(d.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const all = () => tx<Item[]>('readonly', (s) => s.getAll() as IDBRequest<Item[]>);
const put = (i: Item) => tx('readwrite', (s) => s.put(i));
const del = (id: string) => tx('readwrite', (s) => s.delete(id));

async function refresh() {
  const items = await all();
  recQueue.pending = items.filter((i) => !i.failed).length;
  recQueue.failed = items.filter((i) => i.failed).map((i) => ({ id: i.id, label: i.meta.label, error: i.lastError }));
}

export async function enqueueRecording(meta: RecordingMeta, wav: Uint8Array) {
  await put({
    id: meta.id,
    // 深拷贝成纯数据：页面传进来的对象可能带 Vue 响应式代理，IndexedDB 无法克隆代理
    meta: JSON.parse(JSON.stringify(meta)),
    wav: new Blob([wav as BlobPart], { type: 'audio/wav' }),
    attempts: 0, lastError: '', nextTryAt: 0, createdAt: Date.now(), failed: false,
  });
  await refresh();
  void drainRecordings();
}

/** 还没传上去的录音：sentenceId → 是否强制提交（页面据此显示“已录待上传”） */
export async function pendingBySentence(): Promise<Map<number, { forced: boolean; failed: boolean }>> {
  return new Map((await all()).map((i) => [i.meta.sentenceId, { forced: !!i.meta.forced, failed: i.failed }]));
}

/** 还没传上去的录音对应的句子（取新句子时告诉服务端别再给这些） */
export async function pendingSentenceIds(): Promise<number[]> {
  return (await all()).map((i) => i.meta.sentenceId);
}

export async function removeFailed(id: string) {
  await del(id);
  await refresh();
}

let draining = false;
export async function drainRecordings(force = false) {
  if (draining) return;
  draining = true;
  recQueue.uploading = true;
  try {
    const items = (await all()).filter((i) => !i.failed).sort((a, b) => a.createdAt - b.createdAt);
    for (const item of items) {
      if (!force && item.nextTryAt > Date.now()) continue;
      const { label: _l, ...meta } = item.meta;
      const form = new FormData();
      form.append('meta', JSON.stringify(meta));
      form.append('wav', item.wav, `${item.id}.wav`);
      try {
        await postForm('/api/recordings', form);
        await del(item.id);
        recQueue.uploaded++;
        recQueue.needLogin = false;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          await del(item.id);
          recQueue.notices.push(`${item.meta.label}：${err.message}`);
          recQueue.dropped++;
          continue;
        }
        if (err instanceof ApiError && err.status === 401) {
          recQueue.needLogin = true;
          break;
        }
        item.attempts++;
        if (err instanceof ApiError && err.status === 400) {
          item.failed = true;
          item.lastError = err.message;
        } else {
          item.lastError = err instanceof ApiError ? err.message : '网络不通，稍后自动重试';
          item.nextTryAt = Date.now() + RETRY[Math.min(item.attempts - 1, RETRY.length - 1)];
        }
        await put(item);
      }
    }
  } finally {
    draining = false;
    recQueue.uploading = false;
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
  setInterval(() => void drainRecordings(), 5_000);
}
