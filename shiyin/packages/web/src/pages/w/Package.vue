<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { NOISE_SCENES } from '@shiyin/shared';
import { get, post } from '../../lib/api';
import { enqueueRecording, pendingBySentence, recQueue } from '../../lib/recordingQueue';
import { useTake } from '../../lib/useTake';
import { CATEGORY_LABEL, fmtLeft, leftUrgent, pkgName } from '../../lib/types';
import { useNow } from '../../lib/now';
import Icon from '../../components/Icon.vue';
import QueueBar from '../../components/QueueBar.vue';
import QueueNotices from '../../components/QueueNotices.vue';

interface Item { sentenceId: number; seq: number; textDialect: string; textMandarin: string; category: string; status: string; recordingId: string | null; forced: boolean | null; refSec: number | null }
interface Pkg {
  id: number; seq: number; name: string | null; size: number; status: string; batchName: string; province: string; city: string; county: string; dialect: string;
  deadlineAt: string | null; reviewNote: string | null; returnedCount: number;
}

const now = useNow();
const route = useRoute();
const router = useRouter();
const pid = Number(route.params.id);
const pkg = ref<Pkg | null>(null);
const items = ref<Item[]>([]);
const pending = ref(new Map<number, { forced: boolean; failed: boolean }>());
const cur = ref(0);
const loadError = ref('');
const msg = ref('');

const noiseKey = `shiyin.noise.p${pid}`;
const noiseScene = ref<string>((NOISE_SCENES as readonly string[]).includes(localStorage.getItem(noiseKey) ?? '') ? localStorage.getItem(noiseKey)! : '无');
watch(noiseScene, (v) => localStorage.setItem(noiseKey, v));

const take = useTake();
const item = computed(() => items.value[cur.value] ?? null);

type St = 'done' | 'forced' | 'pending' | 'todo';
function stateOf(it: Item): St {
  const p = pending.value.get(it.sentenceId);
  if (p && !p.failed) return 'pending';
  if (it.status === 'done') return it.forced ? 'forced' : 'done';
  return 'todo';
}
const counts = computed(() => {
  const c = { done: 0, pending: 0, todo: 0 };
  for (const it of items.value) {
    const s = stateOf(it);
    if (s === 'pending') c.pending++;
    else if (s === 'todo') c.todo++;
    else c.done++;
  }
  return c;
});

async function refreshPending() {
  pending.value = await pendingBySentence();
}

async function load() {
  loadError.value = '';
  try {
    const d = await get<{ package: Pkg; items: Item[] }>(`/api/w/packages/${pid}`);
    pkg.value = d.package;
    items.value = d.items;
    await refreshPending();
    const next = items.value.findIndex((it) => stateOf(it) === 'todo');
    go(next >= 0 ? next : 0);
  } catch (err) {
    loadError.value = (err as Error).message;
  }
}

function go(i: number) {
  if (take.busy.value) return;
  take.reset();
  cur.value = i;
}

function nextTodo() {
  const n = items.value.length;
  for (let k = 1; k <= n; k++) {
    const i = (cur.value + k) % n;
    if (stateOf(items.value[i]) === 'todo') return go(i);
  }
  go(cur.value); // 全部录完了：停在当前
}

async function submitTake(forced: boolean) {
  const r = take.result.value;
  const it = item.value;
  if (!r || !it) return;
  if (forced && !confirm('这条没通过机检。强制提交会被标记出来，质检时可能被判无效。\n\n确定强制提交吗？（建议先重录）')) return;
  await enqueueRecording(
    {
      id: crypto.randomUUID(), sentenceId: it.sentenceId, speakerId: 0, transcript: it.textDialect, noiseScene: noiseScene.value,
      clientCreatedAt: new Date().toISOString(), clientAnalysis: r.final, device: take.deviceInfo(), forced,
      label: `${pkg.value ? pkgName(pkg.value) : ''}第 ${cur.value + 1} 句`,
    },
    r.wav,
  );
  await refreshPending();
  nextTodo();
}

function onMain() {
  if (take.phase.value === 'idle' || take.phase.value === 'review') void take.start();
  else if (take.phase.value === 'speaking') void take.stop();
}
const buttonText = computed(() => ({
  opening: '麦克风准备中…', arming: '准备…', speaking: '说完了，停止', finishing: '收尾中…', processing: '检测中…', review: '重录', idle: '开始录音',
})[take.phase.value]);
/** 没有说话声、录音被中断、麦克风被收回（纯数字静音）的录音没有用，不能强制提交，只能重录 */
const unforceable = computed(() => take.issues.value.find((i) => i.code === 'interrupted' || i.code === 'digital_silence' || i.code === 'no_voice') ?? null);

async function submitPackage() {
  msg.value = '';
  try {
    await post(`/api/w/packages/${pid}/submit`);
    await router.replace('/w');
  } catch (err) {
    msg.value = (err as Error).message;
  }
}
async function release() {
  const n = counts.value.done + counts.value.pending;
  if (!confirm(n ? `放弃这个任务包？已录的 ${n} 句会作废、不计时长，别人可以重新领走。` : '放弃这个任务包？放弃后别人可以领走。')) return;
  try {
    await post(`/api/w/packages/${pid}/release`);
    await router.replace('/w');
  } catch (err) {
    msg.value = (err as Error).message;
  }
}

// 上传完成（或被拒收移出队列）后刷新服务端状态，不然被拒收的句子会一直卡在“待上传”
watch(() => [recQueue.uploaded, recQueue.dropped], async () => {
  await refreshPending();
  const d = await get<{ package: Pkg; items: Item[] }>(`/api/w/packages/${pid}`).catch(() => null);
  if (d) items.value = d.items;
});

onMounted(load);
</script>

<template>
  <div class="page">
    <div class="top">
      <RouterLink class="back" to="/w"><Icon name="back" /> 任务</RouterLink>
      <QueueBar />
    </div>
    <QueueNotices />
    <p v-if="loadError" class="banner bad">{{ loadError }}</p>
    <p v-if="take.offlineReady.value === false" class="banner warn small">离线处理模块没加载成功，断网时可能录不了，请在有网时刷新页面。</p>

    <template v-if="pkg">
      <div class="card">
        <div class="row between">
          <b>{{ pkg.city || pkg.province }} · {{ pkg.county }} · {{ pkgName(pkg) }}</b>
          <span class="small">{{ counts.done + counts.pending }}/{{ items.length }}</span>
        </div>
        <div class="row between small" style="margin-top: 4px">
          <span class="muted">{{ pkg.batchName }}</span>
          <span v-if="pkg.status === 'claimed'" :class="leftUrgent(pkg.deadlineAt, now) ? 'bad' : 'muted'">剩 {{ fmtLeft(pkg.deadlineAt, now) }}，超时自动释放</span>
        </div>
        <p v-if="pkg.reviewNote" class="note small">管理员退回：{{ pkg.reviewNote }}</p>
        <div class="progress" style="margin: 8px 0"><div :style="{ width: `${((counts.done + counts.pending) / Math.max(1, items.length)) * 100}%` }" /></div>
        <div class="chips">
          <button v-for="(it, i) in items" :key="it.sentenceId" class="chip" :class="[stateOf(it), { cur: i === cur }]" @click="go(i)">{{ i + 1 }}</button>
        </div>
        <div class="legend small muted"><span class="d done" />已录 <span class="d forced" />强制提交 <span class="d pending" />待上传 <span class="d todo" />未录</div>
      </div>

      <p v-if="pkg.status !== 'claimed'" class="banner ok">{{ pkg.status === 'approved' ? '这个任务包已审核通过，时长已计入。' : '已提交，等待管理员审核。' }}</p>
      <template v-if="item && pkg.status === 'claimed'">
        <div class="card sentence">
          <div class="row between small muted">
            <span>第 {{ cur + 1 }} 句 <span v-if="item.category !== 'normal'" class="tag blue">{{ CATEGORY_LABEL[item.category] }}</span><span v-if="item.refSec" class="ref" title="甲方给的预估时长，正常语速读完大约这么久"><Icon name="clock" /> 参考 {{ item.refSec }} 秒</span></span>
            <span v-if="stateOf(item) !== 'todo'" class="tag" :class="stateOf(item) === 'forced' ? 'warn' : 'ok'">{{ { done: '已录', forced: '已强制提交', pending: '待上传', todo: '' }[stateOf(item)] }}，可重录</span>
          </div>
          <p class="dialect">{{ item.textDialect }}</p>
          <p class="mandarin">普通话：{{ item.textMandarin }}</p>
        </div>

        <label class="card row noise">
          <input type="checkbox" :checked="noiseScene === '有噪音'" @change="noiseScene = ($event.target as HTMLInputElement).checked ? '有噪音' : '无'" />
          <span>有背景噪音<span class="muted small">（安静环境不用勾）</span></span>
        </label>

        <section class="recorder">
          <div class="status">
            <template v-if="take.phase.value === 'arming'"><span class="dot amber" />准备，先别说话…</template>
            <template v-else-if="take.phase.value === 'speaking'"><span class="dot red" />请说话 · {{ take.speakSec.value.toFixed(1) }}s</template>
            <template v-else-if="take.phase.value === 'finishing'"><span class="dot amber" />收尾中，请保持安静…</template>
            <template v-else-if="take.phase.value === 'processing'">正在检测…</template>
            <template v-else-if="take.phase.value === 'opening'">麦克风准备中…</template>
          </div>
          <p v-for="(r, i) in take.liveInterrupts.value" :key="i" class="warn small">⚠ {{ r }}</p>
          <button class="main-btn" :class="{ stop: take.phase.value === 'speaking', small: take.phase.value === 'review' }" :disabled="take.busy.value" @click="onMain">{{ buttonText }}</button>
          <p v-if="take.error.value" class="error">{{ take.error.value }}</p>
        </section>

        <div v-if="take.phase.value === 'review' && take.result.value" class="card">
          <div class="verdict" :class="take.passed.value ? 'ok' : 'bad'">
            {{ take.passed.value ? '✓ 机检通过' : '✗ 机检没通过' }}
            <span class="muted small">有效 {{ take.result.value.final.voiceSec.toFixed(1) }} 秒</span>
          </div>
          <ul v-if="take.issues.value.length" class="issues">
            <li v-for="i in take.issues.value" :key="i.code" :class="i.level === 'block' ? 'bad' : 'warn'">{{ i.message }}</li>
          </ul>
          <audio :src="take.audioSrc.value" controls preload="auto" />
          <button v-if="take.passed.value" class="btn primary block lg" style="margin-top: 10px" @click="submitTake(false)">提交，下一句</button>
          <p v-else-if="unforceable" class="small bad" style="margin: 10px 0 0">这条{{ unforceable.code === 'interrupted' ? '录音被中断' : '没有录到有效声音' }}，不能提交，请点上面的“重录”。</p>
          <template v-else>
            <p class="small muted" style="margin: 10px 0 6px">建议点上面的“重录”。确实没法录得更好时，可以强制提交：</p>
            <button class="btn warn-btn block" @click="submitTake(true)">强制提交（会被标记）</button>
          </template>
        </div>
      </template>

      <div v-if="pkg.status === 'claimed'" class="card">
        <template v-if="counts.todo === 0">
          <p v-if="counts.pending" class="warn small">全部录完了，还有 {{ counts.pending }} 条在上传，传完才能提交任务包。</p>
          <button class="btn primary block lg" :disabled="counts.pending > 0" @click="submitPackage">提交任务包</button>
        </template>
        <p v-else class="small muted">还有 {{ counts.todo }} 句没录。全部录完后提交任务包。</p>
        <button v-if="pkg.status === 'claimed' && !pkg.returnedCount" class="btn sm" style="margin-top: 8px" @click="release">放弃这个任务包</button>
        <p v-if="msg" class="error small">{{ msg }}</p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ref { display: inline-flex; align-items: center; gap: 3px; margin-left: 8px; color: var(--accent); }
.ref :deep(svg) { width: 13px; height: 13px; }
.chips { display: grid; grid-template-columns: repeat(10, 1fr); gap: 4px; max-height: 128px; overflow-y: auto; }
.chip { height: 26px; border-radius: 4px; border: 1px solid var(--line); background: #fff; font-size: 12px; color: var(--muted); padding: 0; }
.chip.done { background: var(--green-weak); border-color: #bbf7d0; color: var(--green); }
.chip.forced { background: var(--amber-weak); border-color: #fde68a; color: var(--amber); }
.chip.pending { background: var(--accent-weak); border-color: #bfdbfe; color: var(--accent); }
.chip.cur { outline: 2px solid var(--accent); outline-offset: 1px; font-weight: 700; color: var(--ink); }
.legend { margin-top: 8px; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.legend .d { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-left: 8px; border: 1px solid var(--line); }
.legend .d:first-child { margin-left: 0; }
.legend .d.done { background: var(--green-weak); }
.legend .d.forced { background: var(--amber-weak); }
.legend .d.pending { background: var(--accent-weak); }
.sentence .dialect { font-size: 20px; line-height: 1.7; margin: 8px 0 4px; color: var(--ink); }
.sentence .mandarin { font-size: 14px; color: var(--muted); margin: 0; }
.noise { gap: 10px; font-size: 15px; }
.noise input { width: 20px; height: 20px; }
.recorder { text-align: center; padding: 4px; }
.status { font-size: 16px; min-height: 24px; display: flex; align-items: center; justify-content: center; gap: 8px; }
.dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.dot.red { background: var(--red); animation: blink 1s infinite; }
.dot.amber { background: var(--amber); }
@keyframes blink { 50% { opacity: .3; } }
.note { margin: 8px 0 0; padding: 6px 10px; background: var(--amber-weak); border-radius: 6px; color: #92400e; }
.warn-btn { background: var(--amber); border-color: var(--amber); color: #fff; }
.main-btn { width: 150px; height: 150px; border-radius: 50%; border: 0; background: var(--accent); color: #fff; font-size: 19px; font-weight: 600; margin: 6px auto; box-shadow: 0 6px 18px rgba(59, 130, 246, .3); }
.main-btn.stop { background: var(--red); }
.main-btn.small { width: 88px; height: 88px; font-size: 15px; background: #fff; color: var(--accent); border: 2px solid var(--accent); box-shadow: none; }
.main-btn:disabled { background: #9ca3af; color: #fff; box-shadow: none; border: 0; }
.verdict { font-size: 17px; font-weight: 700; margin-bottom: 6px; }
.issues { list-style: none; padding: 0; margin: 0 0 8px; font-size: 14px; }
audio { width: 100%; margin: 4px 0; }
.back { display: inline-flex; align-items: center; gap: 2px; }
</style>
