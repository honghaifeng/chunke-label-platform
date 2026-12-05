/// <reference lib="webworker" />
import { processRecording } from '@shiyin/shared';

// 常驻 Worker：页面打开时创建并加载好全部代码，之后断网也能处理
self.onmessage = (e: MessageEvent<{ id: number; samples?: Float32Array; sampleRate?: number; ping?: boolean }>) => {
  const { id } = e.data;
  if (e.data.ping) {
    (self as unknown as Worker).postMessage({ id, ok: true, pong: true });
    return;
  }
  try {
    const r = processRecording(e.data.samples!, e.data.sampleRate!);
    const wav = r.wav;
    (self as unknown as Worker).postMessage({ id, ok: true, result: { ...r, samples: undefined, wav } }, [wav.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, ok: false, error: String((err as Error)?.message ?? err) });
  }
};
