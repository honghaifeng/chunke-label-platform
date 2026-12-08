/**
 * 录一条：开麦（新开的先预热）→ 预录 0.6s → “请说话” → 停止后再录 0.5s → 后台处理 + 机检。
 * 这套时序和参数都经过 M0 真机验证（见 docs/M0-真机实测记录.md）。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { QcIssue } from '@shiyin/shared';
import { MicResumeTimeoutError, MicSession, preloadWorklet, type ProcessingFlags } from './recorder';
import { processInBackground, warmUpProcessor, type ProcessedRecording } from './process';
import { reportClientError } from './recordingQueue';

export type TakePhase = 'idle' | 'opening' | 'arming' | 'speaking' | 'finishing' | 'processing' | 'review';

const PRE_ROLL_MS = 600;
const POST_ROLL_MS = 500;
const WARMUP_MS = 800;
const MAX_SPEAK_SEC = 61;
/** 机检出这些问题，多半是麦克风会话坏了（被系统收回 / 静音），下次录音前整个重建 */
const REBUILD_ON = new Set(['digital_silence', 'no_voice', 'interrupted']);

export function useTake() {
  const mic = new MicSession();
  const phase = ref<TakePhase>('idle');
  const level = ref(0);
  const speakSec = ref(0);
  const liveInterrupts = ref<string[]>([]);
  const error = ref('');
  const result = shallowRef<ProcessedRecording | null>(null);
  const interruptions = ref<string[]>([]);
  const applied = ref<ProcessingFlags | null>(null);
  const nativeRate = ref(0);
  const audioSrc = ref('');
  const offlineReady = ref<boolean | null>(null);
  mic.onLevel = (l) => (level.value = l);
  mic.onInterrupt = (r) => liveInterrupts.value.push(r);
  let timer: number | undefined;
  /** 停止录音时记下麦克风信息：之后会话可能被拆掉重建，提交时就读不到了 */
  let capSettings: Record<string, unknown> = {};
  let capLabel = '';

  const issues = computed<QcIssue[]>(() => {
    const list = [...(result.value?.final.issues ?? [])];
    if (interruptions.value.length) list.unshift({ code: 'interrupted', level: 'block', message: `录音被中断：${interruptions.value.join('；')}，请重录` });
    return list;
  });
  const passed = computed(() => !!result.value && !issues.value.some((i) => i.level === 'block'));
  const busy = computed(() => ['opening', 'arming', 'finishing', 'processing'].includes(phase.value));

  function reset() {
    if (audioSrc.value) URL.revokeObjectURL(audioSrc.value);
    audioSrc.value = '';
    result.value = null;
    interruptions.value = [];
    if (phase.value === 'review') phase.value = 'idle';
  }

  async function start() {
    error.value = '';
    reset();
    phase.value = 'opening';
    try {
      const fresh = await mic.open();
      if (fresh) await new Promise((r) => setTimeout(r, WARMUP_MS));
    } catch (err) {
      phase.value = 'idle';
      reportClientError('mic_open', err);
      const e = err as DOMException;
      error.value =
        err instanceof MicResumeTimeoutError ? err.message
        : e?.name === 'NotAllowedError' ? '麦克风权限被拒绝。请在浏览器设置里允许本网站使用麦克风后刷新页面。'
        : e?.name === 'NotFoundError' ? '没有找到麦克风。'
        : `打开麦克风失败：${e?.message ?? err}`;
      return;
    }
    applied.value = mic.applied();
    liveInterrupts.value = [];
    mic.start();
    phase.value = 'arming';
    window.setTimeout(() => {
      if (phase.value !== 'arming') return;
      phase.value = 'speaking';
      const t0 = performance.now();
      speakSec.value = 0;
      timer = window.setInterval(() => {
        speakSec.value = (performance.now() - t0) / 1000;
        if (speakSec.value >= MAX_SPEAK_SEC) void stop();
      }, 100);
    }, PRE_ROLL_MS);
  }

  async function stop() {
    if (phase.value !== 'speaking') return;
    window.clearInterval(timer);
    phase.value = 'finishing';
    await new Promise((r) => setTimeout(r, POST_ROLL_MS));
    const cap = await mic.stop();
    capSettings = mic.settingsRaw();
    capLabel = mic.track?.label ?? '';
    // 被打断过：麦克风可能已被系统收回，下次整个重建
    if (cap.interruptions.length) mic.teardown();
    interruptions.value = cap.interruptions;
    nativeRate.value = cap.sampleRate;
    phase.value = 'processing';
    try {
      const r = await processInBackground(cap.samples, cap.sampleRate);
      result.value = r;
      // 麦克风没有声音 / 完全无声 / 被中断：复用旧会话重录还是没声音，下次开始前重建
      if (r.final.issues.some((i) => REBUILD_ON.has(i.code))) mic.teardown();
      audioSrc.value = URL.createObjectURL(new Blob([r.wav as BlobPart], { type: 'audio/wav' }));
      phase.value = 'review';
    } catch (err) {
      reportClientError('process', err);
      error.value = `处理失败：${(err as Error).message}`;
      phase.value = 'idle';
    }
  }

  /** 设备信息随录音上传，便于排查 */
  function deviceInfo() {
    return {
      userAgent: navigator.userAgent,
      contextSampleRate: nativeRate.value,
      applied: applied.value,
      settings: capSettings,
      trackLabel: capLabel,
      warmupCutSec: result.value?.warmupCutSec ?? 0,
      startArtifactSec: result.value?.startArtifactSec ?? null,
      inWorker: result.value?.inWorker ?? null,
    };
  }

  onMounted(async () => {
    const [w, k] = await Promise.all([warmUpProcessor(), preloadWorklet()]);
    offlineReady.value = w && k;
  });
  onBeforeUnmount(() => {
    window.clearInterval(timer);
    void mic.close();
    if (audioSrc.value) URL.revokeObjectURL(audioSrc.value);
  });

  return { phase, level, speakSec, liveInterrupts, error, result, issues, passed, busy, applied, audioSrc, offlineReady, start, stop, reset, deviceInfo };
}
