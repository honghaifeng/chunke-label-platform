/**
 * 采集原始 PCM 的 AudioWorklet。按 AudioContext 的原生采样率工作，不做任何处理。
 * 主线程发 {cmd:'start'|'stop'} 控制是否回传数据；回传的是拷贝，按约 2048 样本一包。
 */
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.buf = new Float32Array(2048);
    this.len = 0;
    this.port.onmessage = (e) => {
      if (e.data && e.data.cmd === 'start') {
        this.active = true;
        this.len = 0;
      } else if (e.data && e.data.cmd === 'stop') {
        this.flush();
        this.active = false;
        this.port.postMessage({ type: 'stopped' });
      }
    };
  }

  flush() {
    if (this.len > 0) {
      const out = this.buf.slice(0, this.len);
      this.port.postMessage({ type: 'chunk', data: out }, [out.buffer]);
      this.len = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (this.active && input && input.length > 0) {
      const ch = input[0]; // 只取第一声道
      let i = 0;
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.buf.length - this.len);
        this.buf.set(ch.subarray(i, i + n), this.len);
        this.len += n;
        i += n;
        if (this.len === this.buf.length) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
