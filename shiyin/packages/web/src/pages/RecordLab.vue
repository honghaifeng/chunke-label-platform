<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue';
import { M0_TEST_ITEMS, type M0Report, type M0TestItem, type QcIssue, type Tri } from '@shiyin/shared';
import { capabilityCheck, MicSession, preloadWorklet, type ProcessingFlags } from '../lib/recorder';
import { processInBackground, warmUpProcessor, type ProcessedRecording } from '../lib/process';
import { enqueue, drain, queueState, startQueue } from '../lib/uploadQueue';
import { getAccessCode, setAccessCode } from '../lib/api';
import { uuid } from '../lib/uuid';

type Phase = 'idle' | 'opening' | 'arming' | 'speaking' | 'finishing' | 'processing' | 'review';

const PRE_ROLL_MS = 600;
const POST_ROLL_MS = 500;
/** 刚打开的麦克风先输出纯零再淡入（小米实测约 0.7s），预热这么久之后才开始预录 */
const WARMUP_MS = 800;
const MAX_SPEAK_SEC = 61;

const PROMPTS: Record<M0TestItem, string> = {
  normal: '今天下午三点，我们在菜市场门口见面，记得带上购物袋，顺便买两斤青菜回来。',
  noise: '今天下午三点，我们在菜市场门口见面，记得带上购物袋，顺便买两斤青菜回来。',
  ramp: '一、二、三、四、五、六、七、八、九、十（从很轻说到很大声）',
  long:
    '我小时候住在老街上，每天早上天还没亮，隔壁的豆腐坊就开始磨豆子了。街口有一家早点铺，油条刚出锅的时候特别香，' +
    '我们几个小孩总是拿着几毛钱跑过去排队。后来街道改造，豆腐坊搬走了，早点铺也换成了超市，可每次回去，我还是会在那个路口站一会儿，' +
    '想起以前一起排队的那些人，不知道他们现在都过得怎么样。',
  interrupt: '开始说话后，按一下电源键锁屏，几秒后再解锁回来。',
  weaknet: '先关掉 Wi-Fi 和移动数据，录两三条保存；再打开网络，看待上传数量是否自动归零。',
  early: '在“请说话”亮起之前就开口；或者话没说完就点停止。',
};

const caps = capabilityCheck();
const capsOk = caps.filter((c) => !c.optional).every((c) => c.ok);

const setup = reactive({
  tester: localStorage.getItem('shiyin.tester') ?? '',
  deviceLabel: localStorage.getItem('shiyin.device') ?? '',
  accessCode: getAccessCode(),
});
const setupDone = computed(() => setup.tester.trim() && setup.deviceLabel.trim());
function saveSetup() {
  localStorage.setItem('shiyin.tester', setup.tester.trim());
  localStorage.setItem('shiyin.device', setup.deviceLabel.trim());
  setAccessCode(setup.accessCode);
}

const testItem = ref<M0TestItem>('normal');
const itemHint = computed(() => M0_TEST_ITEMS.find((i) => i.key === testItem.value)?.hint ?? '');

const mic = new MicSession();
const phase = ref<Phase>('idle');
const level = ref(0);
const speakSec = ref(0);
const liveInterrupts = ref<string[]>([]);
const errorMsg = ref('');
mic.onLevel = (l) => (level.value = l);
mic.onInterrupt = (r) => liveInterrupts.value.push(r);

let timer: number | undefined;
let speakStartedAt = 0;

// 分析结果只整体替换、不需要深层响应
const result = shallowRef<ProcessedRecording | null>(null);
const captured = reactive({ sampleRate: 0, capturedSec: 0, interruptions: [] as string[] });
const applied = ref<ProcessingFlags | null>(null);
const audioSrc = ref('');
const subjective = reactive<{ noiseSuppressed: Tri; volumeLeveled: Tri }>({ noiseSuppressed: '', volumeLeveled: '' });
const notes = ref('');
const savedCount = ref(0);

const issues = computed<QcIssue[]>(() => {
  const list = [...(result.value?.final.issues ?? [])];
  if (captured.interruptions.length) list.unshift({ code: 'interrupted', level: 'block', message: `录音被中断：${captured.interruptions.join('；')}` });
  return list;
});
const passed = computed(() => !!result.value && !issues.value.some((i) => i.level === 'block'));

async function onMainButton() {
  errorMsg.value = '';
  if (phase.value === 'idle' || phase.value === 'review') return startRecording();
  if (phase.value === 'speaking') return stopRecording();
}

async function startRecording() {
  if (!setupDone.value) {
    errorMsg.value = '请先填写测试人和机型';
    return;
  }
  saveSetup();
  discard();
  phase.value = 'opening';
  try {
    const fresh = await mic.open();
    if (fresh) await new Promise((r) => setTimeout(r, WARMUP_MS));
  } catch (err) {
    phase.value = 'idle';
    const e = err as DOMException;
    errorMsg.value =
      e?.name === 'NotAllowedError' ? '麦克风权限被拒绝。请在浏览器设置里允许本网站使用麦克风后刷新页面。'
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
    speakStartedAt = performance.now();
    speakSec.value = 0;
    timer = window.setInterval(() => {
      speakSec.value = (performance.now() - speakStartedAt) / 1000;
      if (speakSec.value >= MAX_SPEAK_SEC) void stopRecording();
    }, 100);
  }, PRE_ROLL_MS);
}

async function stopRecording() {
  if (phase.value !== 'speaking') return;
  window.clearInterval(timer);
  phase.value = 'finishing';
  await new Promise((r) => setTimeout(r, POST_ROLL_MS));
  const cap = await mic.stop();
  // 录音中被打断过（锁屏、来电、切后台）：麦克风可能已被系统收回，下次开始时整个重建会话
  if (cap.interruptions.length) mic.teardown();
  captured.sampleRate = cap.sampleRate;
  captured.capturedSec = cap.samples.length / cap.sampleRate;
  captured.interruptions = cap.interruptions;
  phase.value = 'processing';
  try {
    const r = await processInBackground(cap.samples, cap.sampleRate);
    result.value = r;
    audioSrc.value = URL.createObjectURL(new Blob([r.wav as BlobPart], { type: 'audio/wav' }));
    phase.value = 'review';
  } catch (err) {
    errorMsg.value = `处理失败：${(err as Error).message}`;
    phase.value = 'idle';
  }
}

function discard() {
  if (audioSrc.value) URL.revokeObjectURL(audioSrc.value);
  audioSrc.value = '';
  result.value = null;
  subjective.noiseSuppressed = '';
  subjective.volumeLeveled = '';
  notes.value = '';
  if (phase.value === 'review') phase.value = 'idle';
}

async function save() {
  const r = result.value;
  if (!r) return;
  const report: M0Report = {
    id: uuid(),
    clientCreatedAt: new Date().toISOString(),
    tester: setup.tester.trim(),
    deviceLabel: setup.deviceLabel.trim(),
    userAgent: navigator.userAgent,
    testItem: testItem.value,
    notes: notes.value.trim(),
    subjective: { ...subjective },
    audio: {
      contextSampleRate: captured.sampleRate,
      requested: mic.requested,
      applied: applied.value ?? { echoCancellation: null, noiseSuppression: null, autoGainControl: null },
      settingsRaw: mic.settingsRaw(),
      capabilitiesRaw: mic.capabilitiesRaw(),
      trackLabel: mic.track?.label ?? '',
      capturedSec: captured.capturedSec,
    },
    interruptions: captured.interruptions,
    processing: r.timingsMs,
    trimOffsetSec: r.trimOffsetSec,
    trimRounds: r.trimRounds,
    startArtifactSec: r.startArtifactSec,
    warmupCutSec: r.warmupCutSec,
    raw: r.raw,
    final: r.final,
    passed: passed.value,
  };
  try {
    await enqueue(report, r.wav);
  } catch (err) {
    errorMsg.value = `保存失败（录音还在，可以再点一次）：${(err as Error).message}`;
    return;
  }
  savedCount.value++;
  discard();
}

const buttonText = computed(() => {
  switch (phase.value) {
    case 'opening': return '麦克风准备中…';
    case 'arming': return '准备…';
    case 'speaking': return '说完了，停止';
    case 'finishing': return '收尾中…';
    case 'processing': return '检测中…';
    case 'review': return '重录';
    default: return '开始录音';
  }
});

const fmtFlag = (v: boolean | null) => (v === null ? '未报告' : v ? '开启' : '已关闭');
const flagClass = (v: boolean | null) => (v === null ? 'warn' : v ? 'bad' : 'good');
const ms = (v: number) => `${Math.round(v)}ms`;
const sec = (v: number) => `${v.toFixed(2)}s`;
const edgeMs = (a: { durationSec: number }, b: { startSec: number; endSec: number }) => `${Math.round(b.startSec * 1000)} / ${Math.round((a.durationSec - b.endSec) * 1000)}ms`;
const db = (v: number) => (v <= -199 ? '—' : `${v.toFixed(1)}dB`);

const offlineReady = ref<boolean | null>(null);
onMounted(async () => {
  startQueue();
  // 趁有网先把处理模块和采集模块加载好，之后断网也能录、能处理
  const [w, k] = await Promise.all([warmUpProcessor(), preloadWorklet()]);
  offlineReady.value = w && k;
});
onBeforeUnmount(() => {
  window.clearInterval(timer);
  void mic.close();
});
</script>

<template>
  <div class="lab">
    <header class="top">
      <div class="brand">拾音 <span>M0 真机验证</span></div>
      <div class="queue" :class="{ off: !queueState.online }">
        <span v-if="offlineReady === false" class="warn-dot" title="离线处理模块没加载成功，断网时会退回页面内处理">⚠ </span>
        <template v-if="!queueState.online">离线 · </template>
        待上传 {{ queueState.pending }}
        <button v-if="queueState.pending" class="link" @click="drain(true)">立即重试</button>
      </div>
    </header>
    <p v-if="queueState.lastError && queueState.pending" class="queue-err">{{ queueState.lastError }}</p>

    <section v-if="!capsOk" class="card danger">
      <h3>这台设备现在不能录音</h3>
      <ul class="caps">
        <li v-for="c in caps" :key="c.key" :class="c.ok ? 'ok' : 'no'">
          <b>{{ c.ok ? '✓' : '✗' }}</b> {{ c.label }}<small v-if="!c.ok">：{{ c.tip }}</small>
        </li>
      </ul>
    </section>
    <details v-else class="card caps-ok">
      <summary>设备自检通过（点开查看）</summary>
      <ul class="caps">
        <li v-for="c in caps" :key="c.key" :class="c.ok ? 'ok' : 'no'">
          <b>{{ c.ok ? '✓' : '✗' }}</b> {{ c.label }}<small v-if="!c.ok">：{{ c.tip }}</small>
        </li>
      </ul>
    </details>

    <section class="card">
      <div class="row2">
        <label>测试人<input v-model="setup.tester" placeholder="姓名" @change="saveSetup" /></label>
        <label>访问口令<input v-model="setup.accessCode" placeholder="向管理员要" @change="saveSetup" /></label>
      </div>
      <label>机型 / 系统 / 浏览器<input v-model="setup.deviceLabel" placeholder="如：华为 Mate 60 / 鸿蒙4.2 / 自带浏览器" @change="saveSetup" /></label>
    </section>

    <section class="card">
      <div class="items">
        <button
          v-for="it in M0_TEST_ITEMS" :key="it.key" class="chip" :class="{ on: testItem === it.key }"
          :disabled="phase !== 'idle' && phase !== 'review'" @click="testItem = it.key"
        >{{ it.label }}</button>
      </div>
      <p class="hint">{{ itemHint }}</p>
      <p class="prompt">{{ PROMPTS[testItem] }}</p>
    </section>

    <section class="recorder" :class="phase">
      <div class="status">
        <template v-if="phase === 'arming'"><span class="dot amber" />准备，先别说话…</template>
        <template v-else-if="phase === 'speaking'"><span class="dot red" />请说话 · {{ speakSec.toFixed(1) }}s</template>
        <template v-else-if="phase === 'finishing'"><span class="dot amber" />收尾中，请保持安静…</template>
        <template v-else-if="phase === 'processing'">正在检测…</template>
        <template v-else>点下方按钮开始，等“请说话”亮起再开口</template>
      </div>
      <div class="meter"><div class="bar" :style="{ width: `${(phase === 'arming' || phase === 'speaking' || phase === 'finishing') ? level * 100 : 0}%` }" /></div>
      <p v-for="(r, i) in liveInterrupts" :key="i" class="interrupt">⚠ {{ r }}</p>
      <button
        class="main-btn" :class="{ stop: phase === 'speaking' }"
        :disabled="['opening', 'arming', 'finishing', 'processing'].includes(phase)"
        @click="onMainButton"
      >{{ buttonText }}</button>
      <p v-if="errorMsg" class="error">{{ errorMsg }}</p>
      <p v-if="savedCount" class="saved">本次已保存 {{ savedCount }} 条，已上传 {{ queueState.uploadedThisSession }} 条</p>
    </section>

    <section v-if="phase === 'review' && result" class="card result">
      <div class="verdict" :class="passed ? 'pass' : 'fail'">{{ passed ? '机检通过' : '机检不通过' }}</div>
      <ul v-if="issues.length" class="issues">
        <li v-for="i in issues" :key="i.code" :class="i.level">{{ i.level === 'block' ? '✗' : '!' }} {{ i.message }}</li>
      </ul>
      <audio :src="audioSrc" controls preload="auto" />

      <table class="metrics">
        <tbody>
          <tr><th>有效时长</th><td>{{ sec(result.final.voiceSec) }}</td><th>文件时长</th><td>{{ sec(result.final.durationSec) }}</td></tr>
          <tr><th>开头留白</th><td>{{ ms(result.final.headSilenceMs) }}</td><th>结尾留白</th><td>{{ ms(result.final.tailSilenceMs) }}</td></tr>
          <tr v-if="result.final.liberal && result.final.strict"><th>首尾·宽松</th><td>{{ edgeMs(result.final, result.final.liberal) }}</td><th>首尾·严格</th><td>{{ edgeMs(result.final, result.final.strict) }}</td></tr>
          <tr><th>最长停顿</th><td>{{ ms(result.final.longestMidSilenceMs) }}</td><th>静音占比</th><td>{{ (result.final.midSilenceRatio * 100).toFixed(0) }}%</td></tr>
          <tr><th>峰值</th><td>{{ db(result.final.peakDbfs) }}</td><th>信噪比</th><td>{{ db(result.final.snrDb) }}</td></tr>
          <tr><th>底噪</th><td>{{ db(result.final.noiseFloorDbfs) }}</td><th>削波</th><td>{{ (result.final.clipRatio * 100).toFixed(3) }}%</td></tr>
          <tr v-if="result.startArtifactSec !== null"><th>开头按键声</th><td colspan="3">已切除（0～{{ result.startArtifactSec.toFixed(2) }}s）</td></tr>
          <tr><th>原生采样率</th><td>{{ captured.sampleRate }}Hz</td><th>处理耗时</th><td>{{ ms(result.timingsMs.total) }}{{ result.inWorker ? '' : '（页面内）' }}</td></tr>
        </tbody>
      </table>

      <div v-if="applied" class="flags">
        <span>浏览器实际状态：</span>
        <span :class="flagClass(applied.noiseSuppression)">降噪 {{ fmtFlag(applied.noiseSuppression) }}</span>
        <span :class="flagClass(applied.autoGainControl)">自动增益 {{ fmtFlag(applied.autoGainControl) }}</span>
        <span :class="flagClass(applied.echoCancellation)">回声消除 {{ fmtFlag(applied.echoCancellation) }}</span>
      </div>

      <div class="subjective">
        <label>回放听，噪声被压掉了吗？
          <select v-model="subjective.noiseSuppressed"><option value="">未判断</option><option value="no">没有，噪声还在</option><option value="yes">被压掉了</option><option value="unsure">说不准</option></select>
        </label>
        <label>回放听，音量被自动拉平了吗？
          <select v-model="subjective.volumeLeveled"><option value="">未判断</option><option value="no">没有，轻重分明</option><option value="yes">被拉平了</option><option value="unsure">说不准</option></select>
        </label>
        <label>备注<textarea v-model="notes" rows="2" placeholder="有什么异常都写这里" /></label>
      </div>
      <div class="actions">
        <button class="ghost" @click="discard">丢弃</button>
        <button class="primary" @click="save">保存并上传</button>
      </div>
      <p class="hint">M0 阶段不通过的录音也请保存，它们是排查问题的依据。</p>
    </section>
  </div>
</template>

<style scoped>
.lab { max-width: 560px; margin: 0 auto; padding: 12px 14px 48px; }
.top { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
.brand { font-size: 20px; font-weight: 700; color: var(--ink); }
.brand span { font-size: 13px; font-weight: 500; color: var(--muted); margin-left: 6px; }
.queue { font-size: 13px; color: var(--muted); }
.queue.off { color: var(--amber); }
.warn-dot { color: var(--amber); }
.queue-err { font-size: 12px; color: var(--red); margin: -4px 0 8px; }
.link { background: none; border: 0; color: var(--accent); padding: 0 0 0 6px; font-size: 13px; }

.card { background: var(--card); border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; box-shadow: var(--shadow); }
.card.danger { border: 1px solid var(--red); }
.card h3 { margin: 0 0 8px; font-size: 15px; color: var(--red); }
.caps-ok summary { font-size: 13px; color: var(--green); cursor: pointer; }
.caps { list-style: none; padding: 0; margin: 8px 0 0; font-size: 13px; }
.caps li { padding: 2px 0; }
.caps .ok b { color: var(--green); }
.caps .no b { color: var(--red); }
.caps small { color: var(--muted); }

label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 8px; }
input, select, textarea { display: block; width: 100%; margin-top: 4px; padding: 9px 10px; font-size: 15px; border: 1px solid var(--line); border-radius: 8px; background: #fff; color: var(--ink); box-sizing: border-box; }
.row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

.items { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { border: 1px solid var(--line); background: #fff; border-radius: 16px; padding: 5px 11px; font-size: 13px; color: var(--ink); }
.chip.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.chip:disabled { opacity: .5; }
.hint { font-size: 12px; color: var(--muted); margin: 8px 0 0; }
.prompt { font-size: 18px; line-height: 1.7; color: var(--ink); margin: 10px 0 2px; }

.recorder { text-align: center; padding: 16px 4px 8px; }
.status { font-size: 16px; min-height: 24px; color: var(--ink); display: flex; align-items: center; justify-content: center; gap: 8px; }
.dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.dot.red { background: var(--red); animation: blink 1s infinite; }
.dot.amber { background: var(--amber); }
@keyframes blink { 50% { opacity: .3; } }
.meter { height: 8px; background: var(--line); border-radius: 4px; margin: 12px 8px; overflow: hidden; }
.bar { height: 100%; background: var(--green); transition: width 80ms linear; }
.speaking .bar { background: var(--accent); }
.main-btn { width: 180px; height: 180px; border-radius: 50%; border: 0; background: var(--accent); color: #fff; font-size: 20px; font-weight: 600; margin: 8px auto; box-shadow: 0 6px 18px rgba(31, 94, 255, .3); }
.main-btn.stop { background: var(--red); box-shadow: 0 6px 18px rgba(220, 53, 69, .3); }
.main-btn:disabled { background: #9aa6bd; box-shadow: none; }
.interrupt { color: var(--amber); font-size: 13px; margin: 4px 0; }
.error { color: var(--red); font-size: 14px; }
.saved { color: var(--muted); font-size: 13px; }

.verdict { font-size: 18px; font-weight: 700; margin-bottom: 6px; }
.verdict.pass { color: var(--green); }
.verdict.fail { color: var(--red); }
.issues { list-style: none; padding: 0; margin: 0 0 10px; font-size: 14px; }
.issues .block { color: var(--red); }
.issues .warn { color: var(--amber); }
audio { width: 100%; margin: 4px 0 10px; }
.metrics { width: 100%; font-size: 13px; border-collapse: collapse; }
.metrics th { text-align: left; color: var(--muted); font-weight: 400; padding: 3px 0; }
.metrics td { text-align: right; padding: 3px 10px 3px 0; font-variant-numeric: tabular-nums; }
.flags { font-size: 13px; margin: 10px 0; display: flex; flex-wrap: wrap; gap: 4px 10px; }
.flags .good { color: var(--green); }
.flags .bad { color: var(--red); font-weight: 600; }
.flags .warn { color: var(--amber); }
.subjective { margin-top: 8px; }
.actions { display: flex; gap: 10px; margin-top: 6px; }
.actions button { flex: 1; height: 44px; border-radius: 10px; font-size: 16px; }
.primary { background: var(--accent); color: #fff; border: 0; }
.ghost { background: #fff; color: var(--ink); border: 1px solid var(--line); }
</style>
