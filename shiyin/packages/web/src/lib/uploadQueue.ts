/**
 * 断网不丢录音：录完先写进 IndexedDB，再由后台逐条上传，失败自动重试。
 * 服务端按 id 幂等，重复上传同一条不会产生两份。
 */
import { reactive } from 'vue';
import type { M0Report } from '@shiyin/shared';
import { ApiError, api, uploadTimeoutMs } from './api';

interface QueueItem {
  id: string;
  report: M0Report;
  wav: Blob;
  attempts: number;
  lastError: string;
  nextTryAt: number;
  createdAt: number;
}

const DB_NAME = 'shiyin';
const STORE = 'uploads';
const RETRY_DELAYS = [2_000, 5_000, 15_000, 30_000, 60_000];

export const queueState = reactive({
  pending: 0,
  uploading: false,
  lastError: '',
  uploadedThisSession: 0,
  online: navigator.onLine,
});

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const all = () => tx<QueueItem[]>('readonly', (s) => s.getAll() as IDBRequest<QueueItem[]>);
const put = (item: QueueItem) => tx('readwrite', (s) => s.put(item));
const del = (id: string) => tx('readwrite', (s) => s.delete(id));

async function refreshCount() {
  queueState.pending = (await all()).length;
}

export async function enqueue(report: M0Report, wav: Uint8Array) {
  await put({
    id: report.id,
    // 深拷贝成纯数据：页面传进来的对象可能带 Vue 响应式代理，IndexedDB 无法克隆代理
    report: JSON.parse(JSON.stringify(report)) as M0Report,
    wav: new Blob([wav as BlobPart], { type: 'audio/wav' }),
    attempts: 0,
    lastError: '',
    nextTryAt: 0,
    createdAt: Date.now(),
  });
  await refreshCount();
  void drain();
}

let draining = false;

/** 逐条上传到期的项。force=true 时忽略退避时间（用户点“立即重试”） */
export async function drain(force = false) {
  if (draining) return;
  draining = true;
  queueState.uploading = true;
  try {
    const items = (await all()).sort((a, b) => a.createdAt - b.createdAt);
    for (const item of items) {
      if (!force && item.nextTryAt > Date.now()) continue;
      try {
        const form = new FormData();
        form.append('report', JSON.stringify(item.report));
        form.append('wav', item.wav, `${item.id}.wav`);
        // 上传超时按录音体积算（默认 15 秒对长录音不够）
        await api('/api/m0/reports', { method: 'POST', body: form }, { timeoutMs: uploadTimeoutMs(item.wav.size) });
        await del(item.id);
        queueState.uploadedThisSession++;
        queueState.lastError = '';
      } catch (err) {
        item.attempts++;
        item.lastError = err instanceof ApiError ? `服务器拒收：${err.message}` : (err as Error).message;
        item.nextTryAt = Date.now() + RETRY_DELAYS[Math.min(item.attempts - 1, RETRY_DELAYS.length - 1)];
        await put(item);
        queueState.lastError = item.lastError;
        // 口令错误之类的问题重试也没用，后面的也不用试了
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) break;
      }
    }
  } finally {
    draining = false;
    queueState.uploading = false;
    await refreshCount();
  }
}

let started = false;

export function startQueue() {
  if (started) return;
  started = true;
  void refreshCount().then(() => drain());
  window.addEventListener('online', () => {
    queueState.online = true;
    void drain(true);
  });
  window.addEventListener('offline', () => (queueState.online = false));
  setInterval(() => void drain(), 5_000);
}
