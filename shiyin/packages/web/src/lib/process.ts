import { processRecording, type ProcessResult } from '@shiyin/shared';

export type ProcessedRecording = Omit<ProcessResult, 'samples'> & { inWorker: boolean; workerError?: string };

type Reply = { id: number; ok: boolean; result?: ProcessResult; error?: string; pong?: boolean };

/**
 * 录音处理放在常驻 Worker 里，避免长句处理时页面卡住。
 *
 * 断网要点（小米实测：关掉 Wi-Fi 后录完报“Worker 出错”，录音丢失）：
 * - Worker 脚本必须在页面打开时就加载好（warmUpProcessor），录完再去下载的话断网时拿不到；
 * - 发给 Worker 的是拷贝，原始录音留在页面里，Worker 出任何问题都能退回主线程处理，录音不丢。
 */
let worker: Worker | null = null;
let broken = '';
let seq = 0;
const pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();

function failAll(reason: string) {
  broken = reason;
  for (const p of pending.values()) p.reject(new Error(reason));
  pending.clear();
  worker?.terminate();
  worker = null;
}

/** 页面打开时调用：创建 Worker 并确认它已加载完毕（ping 通）。失败也没关系，处理时会退回主线程 */
export async function warmUpProcessor(): Promise<boolean> {
  if (worker) return true;
  if (typeof Worker === 'undefined') {
    broken = '浏览器不支持 Worker';
    return false;
  }
  try {
    worker = new Worker(new URL('./process.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<Reply>) => {
      const p = pending.get(e.data.id);
      if (p) {
        pending.delete(e.data.id);
        p.resolve(e.data);
      }
    };
    worker.onerror = (e) => failAll(e.message || 'Worker 加载或运行出错');
    const reply = await call({ ping: true }, 10_000);
    broken = '';
    return !!reply.pong;
  } catch (err) {
    failAll((err as Error).message);
    return false;
  }
}

function call(msg: object, timeoutMs: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    if (!worker) return reject(new Error(broken || 'Worker 不可用'));
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Worker 处理超时'));
    }, timeoutMs);
    pending.set(id, {
      resolve: (r) => { clearTimeout(timer); resolve(r); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    // 不转移 buffer：发拷贝，原数据留给主线程兜底
    worker.postMessage({ id, ...msg });
  });
}

export function processorStatus() {
  return { ready: !!worker && !broken, error: broken };
}

export async function processInBackground(samples: Float32Array, sampleRate: number): Promise<ProcessedRecording> {
  let workerError = broken || undefined;
  if (worker && !broken) {
    try {
      const res = await call({ samples, sampleRate }, 20_000);
      if (!res.ok || !res.result) throw new Error(res.error ?? '处理失败');
      const { samples: _s, ...rest } = res.result;
      return { ...rest, inWorker: true };
    } catch (err) {
      workerError = (err as Error).message;
      console.warn('Worker 处理失败，改在主线程处理', err);
    }
  }
  const { samples: _s, ...rest } = processRecording(samples, sampleRate);
  return { ...rest, inWorker: false, workerError };
}
