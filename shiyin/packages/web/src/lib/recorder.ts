/**
 * 麦克风采集会话。第一次录音时打开麦克风，之后保持打开，避免 iOS 每条都弹授权。
 * 只采原始 PCM（AudioWorklet），不用 MediaRecorder（iOS 上输出有损格式）。
 */

export interface ProcessingFlags {
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
}

export interface CaptureResult {
  samples: Float32Array;
  sampleRate: number;
  interruptions: string[];
}

const REQUESTED = { echoCancellation: false, noiseSuppression: false, autoGainControl: false } as const;

/**
 * 采集模块预先下载成 Blob URL。锁屏后麦克风会话要重建，若此时断网，再去服务器取 /capture-worklet.js 会失败。
 */
let workletUrl: string | null = null;
export async function preloadWorklet(): Promise<boolean> {
  if (workletUrl) return true;
  try {
    const res = await fetch('/capture-worklet.js', { cache: 'no-cache' });
    if (!res.ok) return false;
    workletUrl = URL.createObjectURL(new Blob([await res.text()], { type: 'application/javascript' }));
    return true;
  } catch {
    return false;
  }
}

/** 恢复 AudioContext 超时：部分安卓 / 微信里 resume() 会一直挂着不返回 */
const RESUME_TIMEOUT_MS = 2_500;

/** 恢复音频超时：会话已拆掉，用户再点一次就会整个重建 */
export class MicResumeTimeoutError extends Error {
  constructor() {
    super('麦克风没有响应，已重新准备，请再点一次“开始录音”');
    this.name = 'MicResumeTimeoutError';
  }
}

/** 等待 promise，超时返回 false（不抛错） */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms)));
  try {
    return await Promise.race([p.then(() => true, () => true), t]);
  } finally {
    clearTimeout(timer);
  }
}

export class MicSession {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private chunks: Float32Array[] = [];
  private recording = false;
  private interruptions: string[] = [];
  private stopResolve: (() => void) | null = null;
  private wakeLock: { release(): Promise<void> } | null = null;

  /** 实时电平（0～1，RMS 映射），给页面画音量条 */
  onLevel: (level: number) => void = () => {};
  /** 录音中出现中断时通知页面 */
  onInterrupt: (reason: string) => void = () => {};
  /** 已采集的样本数 */
  capturedSamples = 0;

  get sampleRate() {
    return this.ctx?.sampleRate ?? 0;
  }

  get requested() {
    return { ...REQUESTED };
  }

  get track(): MediaStreamTrack | null {
    return this.stream?.getAudioTracks()[0] ?? null;
  }

  /** 必须在用户点击的回调里调用（iOS 要求手势内创建/恢复 AudioContext） */
  /** 返回 true 表示这次是新打开的麦克风（需要预热），false 表示复用已打开的会话 */
  async open(): Promise<boolean> {
    if (this.isAlive()) {
      if (this.ctx!.state !== 'running') await this.resumeOrReset();
      return false;
    }
    // 会话已失效（例如小米锁屏后系统收回麦克风，track 变成 ended），整个重建。
    // 拆除必须是同步的：iOS 要求在点击手势内创建 AudioContext，前面不能有 await
    this.teardown();
    // 先在手势内同步创建并恢复 AudioContext，再去申请麦克风（await 之后可能已不在手势内）
    const Ctx: typeof AudioContext = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctx({ latencyHint: 'interactive' });
    const resumed = this.ctx.resume();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...REQUESTED, channelCount: 1 },
        video: false,
      });
    } catch (err) {
      await this.ctx.close().catch(() => {});
      this.ctx = null;
      throw err;
    }
    // 这里不判超时，最后统一检查一次状态
    await within(resumed, RESUME_TIMEOUT_MS);
    await this.ctx.audioWorklet.addModule(workletUrl ?? '/capture-worklet.js');
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'capture-processor', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
    // 输出接一个 0 增益到扬声器：部分浏览器只有连到 destination 的节点才会被驱动
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    src.connect(this.node).connect(mute).connect(this.ctx.destination);

    this.node.port.onmessage = (e: MessageEvent) => {
      if (e.data.type === 'chunk') {
        const data = e.data.data as Float32Array;
        if (this.recording) {
          this.chunks.push(data);
          this.capturedSamples += data.length;
        }
        let s = 0;
        for (let i = 0; i < data.length; i++) s += data[i] * data[i];
        const db = 10 * Math.log10(s / data.length + 1e-12);
        this.onLevel(Math.max(0, Math.min(1, (db + 60) / 60)));
      } else if (e.data.type === 'stopped') {
        this.stopResolve?.();
      }
    };

    const track = this.track!;
    track.addEventListener('ended', () => this.interrupt('麦克风被系统关闭（track ended）'));
    track.addEventListener('mute', () => this.interrupt('麦克风被静音（track muted）'));
    this.ctx.addEventListener('statechange', () => {
      if (this.ctx && this.ctx.state !== 'running') this.interrupt(`音频被挂起（AudioContext ${this.ctx.state}）`);
    });
    document.addEventListener('visibilitychange', this.onVisibility);
    if (this.ctx.state !== 'running') await this.resumeOrReset();
    return true;
  }

  /** 恢复 AudioContext，最多等 RESUME_TIMEOUT_MS；超时就拆掉会话（下次整个重建）并提示用户再点一次 */
  private async resumeOrReset() {
    const ctx = this.ctx!;
    const ok = await within(ctx.resume(), RESUME_TIMEOUT_MS);
    if (!ok || (ctx.state as AudioContextState) !== 'running') {
      this.teardown();
      throw new MicResumeTimeoutError();
    }
  }

  /** 麦克风轨道还活着、没有被系统静音（muted）、AudioContext 没被关闭 */
  isAlive(): boolean {
    const t = this.track;
    return !!(this.stream && this.ctx && this.node && t?.readyState === 'live' && t.muted === false && this.ctx.state !== 'closed');
  }

  /** 同步拆除当前会话（不等待关闭完成），下次 open() 会重新申请麦克风 */
  teardown() {
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.ctx && this.ctx.state !== 'closed') void this.ctx.close().catch(() => {});
    this.stream = null;
    this.ctx = null;
    this.node = null;
    this.recording = false;
  }

  private onVisibility = () => {
    if (document.visibilityState === 'hidden') this.interrupt('页面切到后台或锁屏');
  };

  private interrupt(reason: string) {
    if (!this.recording || this.interruptions.includes(reason)) return;
    this.interruptions.push(reason);
    this.onInterrupt(reason);
  }

  /** 读回浏览器实际生效的处理项。浏览器不报告的项为 null */
  applied(): ProcessingFlags {
    const s = (this.track?.getSettings() ?? {}) as MediaTrackSettings;
    const pick = (v: unknown) => (typeof v === 'boolean' ? v : null);
    return {
      echoCancellation: pick(s.echoCancellation),
      noiseSuppression: pick(s.noiseSuppression),
      autoGainControl: pick(s.autoGainControl),
    };
  }

  settingsRaw(): Record<string, unknown> {
    return { ...(this.track?.getSettings() ?? {}) } as Record<string, unknown>;
  }

  capabilitiesRaw(): Record<string, unknown> | null {
    const t = this.track as (MediaStreamTrack & { getCapabilities?: () => MediaTrackCapabilities }) | null;
    if (!t?.getCapabilities) return null;
    try {
      return { ...t.getCapabilities() } as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  start() {
    if (!this.node) throw new Error('麦克风未打开');
    this.chunks = [];
    this.capturedSamples = 0;
    this.interruptions = [];
    this.recording = true;
    this.node.port.postMessage({ cmd: 'start' });
    void this.keepAwake();
  }

  async stop(): Promise<CaptureResult> {
    if (!this.node) throw new Error('麦克风未打开');
    const done = new Promise<void>((r) => (this.stopResolve = r));
    this.node.port.postMessage({ cmd: 'stop' });
    // AudioContext 被挂起时 worklet 不会回复，最多等 500ms
    await Promise.race([done, new Promise((r) => setTimeout(r, 500))]);
    this.recording = false;
    this.stopResolve = null;
    void this.releaseWakeLock();
    const total = this.chunks.reduce((a, c) => a + c.length, 0);
    const samples = new Float32Array(total);
    let o = 0;
    for (const c of this.chunks) {
      samples.set(c, o);
      o += c.length;
    }
    this.chunks = [];
    return { samples, sampleRate: this.sampleRate, interruptions: [...this.interruptions] };
  }

  /** 离开页面时释放麦克风 */
  async close() {
    this.teardown();
    void this.releaseWakeLock();
  }

  private async keepAwake() {
    try {
      const wl = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
      if (wl && !this.wakeLock) this.wakeLock = await wl.request('screen');
    } catch {
      /* 不支持或被拒绝时忽略 */
    }
  }

  private async releaseWakeLock() {
    const wl = this.wakeLock;
    this.wakeLock = null;
    await wl?.release().catch(() => {});
  }
}

/** 进页面自检 */
export function capabilityCheck() {
  return [
    { key: 'https', label: 'HTTPS 安全环境', ok: window.isSecureContext, tip: '必须用 https:// 打开，否则浏览器禁止使用麦克风' },
    { key: 'mic', label: '麦克风接口', ok: !!navigator.mediaDevices?.getUserMedia, tip: '浏览器不支持录音，请换 Chrome 或系统浏览器' },
    { key: 'worklet', label: 'AudioWorklet', ok: typeof AudioWorkletNode !== 'undefined', tip: '浏览器太旧（iOS 需 14.5 以上）' },
    { key: 'idb', label: '本地缓存（IndexedDB）', ok: typeof indexedDB !== 'undefined', tip: '无法断网暂存录音，可能处于无痕模式' },
    { key: 'worker', label: '后台处理（Worker）', ok: typeof Worker !== 'undefined', tip: '处理会在主线程进行，录完可能卡顿一下' },
    { key: 'wakelock', label: '屏幕常亮', ok: 'wakeLock' in navigator, tip: '不支持时请手动把自动锁屏调长', optional: true },
  ];
}
