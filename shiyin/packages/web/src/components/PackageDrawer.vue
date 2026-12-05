<script setup lang="ts">
/**
 * 任务包抽屉：逐句试听、历次领取记录；待审核的包在这里审核（通过 / 退回修改 / 作废重发），录制中的可以延期、收回。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { get, post, recordingAudioUrl } from '../lib/api';
import { useNow } from '../lib/now';
import { CLAIM_OUTCOME, fmtDateTime, fmtHours, fmtLeft, leftUrgent, PACKAGE_STATUS } from '../lib/types';
import Icon from './Icon.vue';

interface Pkg {
  id: number; seq: number; size: number; status: string; batchId: number; province: string; city: string; county: string; workerName: string | null;
  claimedAt: string | null; deadlineAt: string | null; submittedAt: string | null; reviewedAt: string | null; reviewNote: string | null;
  returnedCount: number; reviewerName: string | null;
}
interface Item {
  id: number; seq: number; textDialect: string; textMandarin: string; status: string; recordingId: string | null;
  durationSec: number | null; voiceSec: number | null; forced: boolean | null; noiseScene: string | null; recordedAt: string | null;
  issues: Array<{ code: string; level: string; message: string }> | null; attempts: number;
}
interface Claim { id: number; claimedAt: string; endedAt: string | null; outcome: string | null; workerId: number; workerName: string; recordings: number }

/** nextId：列表里下一个待审核的包（审核完可以直接打开它） */
const props = defineProps<{ pkgId: number; nextId?: number | null }>();
const emit = defineEmits<{ close: []; changed: []; open: [id: number] }>();
const now = useNow();
const pkg = ref<Pkg | null>(null);
const items = ref<Item[]>([]);
const claims = ref<Claim[]>([]);
const playing = ref<string | null>(null);
const marked = ref(new Set<number>());
const note = ref('');
const busy = ref(false);
const msg = ref('');

async function load() {
  const d = await get<{ package: Pkg; items: Item[]; claims: Claim[] }>(`/api/batches/packages/${props.pkgId}`);
  pkg.value = d.package;
  items.value = d.items;
  claims.value = d.claims;
  marked.value = new Set();
  note.value = '';
}
onMounted(load);

const reviewing = computed(() => pkg.value?.status === 'submitted');
const totals = computed(() => ({
  duration: items.value.reduce((a, i) => a + (i.durationSec ?? 0), 0),
  forced: items.value.filter((i) => i.forced).length,
}));
function toggle(id: number) {
  const s = new Set(marked.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  marked.value = s;
}

async function act(fn: () => Promise<unknown>, ok?: string): Promise<boolean> {
  busy.value = true;
  msg.value = '';
  try {
    await fn();
    emit('changed');
    await load();
    if (ok) msg.value = ok;
    return true;
  } catch (err) {
    msg.value = (err as Error).message;
    return false;
  } finally {
    busy.value = false;
  }
}
const approve = () => act(() => post('/api/batches/packages/approve', { ids: [props.pkgId] }), '已审核通过，时长已计入兼职');
/** 通过后直接打开下一个待审核的包 */
async function approveNext() {
  const next = props.nextId;
  if ((await act(() => post('/api/batches/packages/approve', { ids: [props.pkgId] }), '已审核通过')) && next) emit('open', next);
}

/** 试听：可以播完自动播下一句，连着听完一整包 */
const autoNext = ref(false);
const playable = computed(() => items.value.filter((i) => i.recordingId).map((i) => i.recordingId!));
function play(id: string | null) {
  playing.value = id;
}
function onEnded() {
  if (!autoNext.value || !playing.value) return;
  const i = playable.value.indexOf(playing.value);
  play(playable.value[i + 1] ?? null);
}
watch(playing, async (id) => {
  if (!id) return;
  await nextTick();
  const row = document.querySelector<HTMLElement>(`.drawer [data-rec="${id}"]`);
  const body = row?.closest<HTMLElement>('.drawer-body');
  if (!row || !body) return;
  // 当前句和下面的播放器都要露出来；不用 smooth，连续播放换句时不会被动画打断
  const player = row.nextElementSibling as HTMLElement | null;
  const top = row.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
  const bottom = (player ?? row).getBoundingClientRect().bottom - body.getBoundingClientRect().top + body.scrollTop;
  if (top < body.scrollTop) body.scrollTop = top - 8;
  else if (bottom > body.scrollTop + body.clientHeight) body.scrollTop = Math.min(top - 8, bottom - body.clientHeight + 8);
});
function giveBack() {
  if (!marked.value.size && !note.value.trim()) {
    msg.value = '请勾选要重录的句子，或写明退回原因';
    return;
  }
  if (!confirm(`退回给 ${pkg.value?.workerName} 修改？${marked.value.size ? `勾选的 ${marked.value.size} 句需要重录，` : ''}重新计时。`)) return;
  void act(() => post(`/api/batches/packages/${props.pkgId}/return`, { sentenceIds: [...marked.value], note: note.value.trim() }), '已退回');
}
function voidPkg() {
  if (!confirm('作废这个任务包？包里的录音全部作废、不计时长，任务包重新开放给其他人领取。')) return;
  void act(() => post(`/api/batches/packages/${props.pkgId}/void`), '已作废，任务包重新开放');
}
function extend() {
  const h = prompt('延长几个小时？', '12');
  if (!h) return;
  void act(() => post(`/api/batches/packages/${props.pkgId}/extend`, { hours: Number(h) }), '已延期');
}
function reclaim() {
  if (!confirm(`收回 ${pkg.value?.workerName} 领的这个任务包？已录的不计时长（后台仍可查看），其他人可以重新领取。`)) return;
  void act(() => post(`/api/batches/packages/${props.pkgId}/reclaim`), '已收回');
}
const itemState = (it: Item) => (it.status !== 'done' ? ['未录', ''] : it.forced ? ['强制提交', 'warn'] : ['已录', 'ok']);
</script>

<template>
  <div class="drawer-mask" @click="emit('close')" />
  <div class="drawer">
    <div class="drawer-head">
      <div v-if="pkg">
        <b>{{ pkg.city || pkg.province }} · {{ pkg.county }} · 第 {{ pkg.seq }} 包</b>
        <span class="tag" :class="PACKAGE_STATUS[pkg.status]?.tone" style="margin-left: 8px">{{ PACKAGE_STATUS[pkg.status]?.label }}</span>
        <div class="small muted" style="margin-top: 2px">
          {{ pkg.workerName ?? '未领取' }} · {{ items.filter((i) => i.status === 'done').length }}/{{ pkg.size }} 句 · {{ fmtHours(totals.duration) }}<template v-if="totals.forced"> · 强制提交 {{ totals.forced }}</template>
        </div>
      </div>
      <div class="row">
        <RouterLink v-if="pkg" class="btn sm" :to="`/admin/recordings?batchId=${pkg.batchId}&packageId=${pkg.id}&status=all`">全部录音记录</RouterLink>
        <button class="btn sm" @click="emit('close')"><Icon name="x" /></button>
      </div>
    </div>

    <div v-if="pkg" class="drawer-body">
      <div class="meta">
        <div v-if="pkg.claimedAt"><span>领取</span>{{ fmtDateTime(pkg.claimedAt) }}</div>
        <div v-if="pkg.status === 'claimed'"><span>截止</span><b :class="leftUrgent(pkg.deadlineAt, now) ? 'bad' : ''">{{ fmtDateTime(pkg.deadlineAt) }}（剩 {{ fmtLeft(pkg.deadlineAt, now) }}）</b></div>
        <div v-if="pkg.submittedAt"><span>提交</span>{{ fmtDateTime(pkg.submittedAt) }}</div>
        <div v-if="pkg.reviewedAt"><span>审核</span>{{ fmtDateTime(pkg.reviewedAt) }} {{ pkg.reviewerName }}</div>
        <div v-if="pkg.returnedCount"><span>退回</span>{{ pkg.returnedCount }} 次<template v-if="pkg.reviewNote">：{{ pkg.reviewNote }}</template></div>
      </div>

      <div v-if="reviewing" class="review">
        <div class="row between">
          <b>审核</b>
          <span class="small muted">试听后：全部合格点“通过”；个别句子不合格就勾选后“退回修改”，兼职只需重录勾选的句子</span>
        </div>
        <textarea v-model="note" class="input" rows="2" placeholder="退回原因（可选，兼职能看到）" />
        <div class="row" style="margin-top: 8px">
          <button class="btn primary" :disabled="busy" @click="approve"><Icon name="check" /> 通过</button>
          <button v-if="nextId" class="btn" :disabled="busy" title="通过这个包，然后打开下一个待审核的包" @click="approveNext">通过并审核下一个</button>
          <button class="btn" :disabled="busy" @click="giveBack">退回修改{{ marked.size ? `（${marked.size} 句重录）` : '' }}</button>
          <span class="grow" />
          <button class="btn danger" :disabled="busy" @click="voidPkg">作废重发</button>
        </div>
      </div>
      <div v-else-if="pkg.status === 'claimed'" class="row" style="margin-bottom: 12px">
        <button class="btn sm" :disabled="busy" @click="extend"><Icon name="clock" /> 延期</button>
        <button class="btn sm danger" :disabled="busy" @click="reclaim">收回</button>
      </div>
      <p v-if="msg" class="banner row between" :class="msg.startsWith('已') ? 'ok' : 'bad'">
        <span>{{ msg }}</span>
        <button v-if="msg.startsWith('已') && !reviewing && nextId" class="btn sm primary" @click="emit('open', nextId!)">审核下一个 →</button>
      </p>

      <div v-if="playable.length" class="row listen">
        <button class="btn sm" @click="autoNext = true; play(playable[0])"><Icon name="play" /> 从第 1 句连续试听</button>
        <label class="small"><input v-model="autoNext" type="checkbox" /> 播完自动播下一句</label>
        <button v-if="playing" class="btn sm" @click="play(null)">停止</button>
      </div>

      <table class="grid">
        <thead><tr><th v-if="reviewing">重录</th><th>#</th><th>方言文本</th><th>状态</th><th>时长</th><th>录制次数</th><th></th></tr></thead>
        <tbody>
          <template v-for="(it, idx) in items" :key="it.id">
            <tr :class="{ marked: marked.has(it.id), now: playing && playing === it.recordingId }" :data-rec="it.recordingId ?? undefined">
              <td v-if="reviewing"><input type="checkbox" :checked="marked.has(it.id)" :disabled="!it.recordingId" @change="toggle(it.id)" /></td>
              <td>{{ idx + 1 }}</td>
              <td>
                {{ it.textDialect }}
                <div class="small muted">{{ it.textMandarin }}</div>
                <div v-for="i in (it.issues ?? []).filter((x) => x.level === 'block')" :key="i.code" class="warn small">{{ i.message }}</div>
              </td>
              <td><span class="tag" :class="itemState(it)[1]">{{ itemState(it)[0] }}</span><div v-if="it.noiseScene === '有噪音'" class="small muted">有噪音</div></td>
              <td>{{ it.durationSec ? `${it.durationSec.toFixed(1)}s` : '' }}</td>
              <td>{{ it.attempts || '' }}</td>
              <td><button v-if="it.recordingId" class="btn sm" :class="{ primary: playing === it.recordingId }" @click="play(playing === it.recordingId ? null : it.recordingId)"><Icon name="play" /></button></td>
            </tr>
            <tr v-if="playing && playing === it.recordingId"><td :colspan="reviewing ? 7 : 6"><audio :src="recordingAudioUrl(it.recordingId!)" controls autoplay style="width: 100%" @ended="onEnded" /></td></tr>
          </template>
        </tbody>
      </table>

      <template v-if="claims.length">
        <h3 class="sub-title">领取记录</h3>
        <table class="grid">
          <thead><tr><th>兼职</th><th>领取</th><th>结束</th><th>结果</th><th>当时录的</th><th></th></tr></thead>
          <tbody>
            <tr v-for="c in claims" :key="c.id">
              <td>{{ c.workerName }}</td>
              <td class="small">{{ fmtDateTime(c.claimedAt) }}</td>
              <td class="small">{{ c.endedAt ? fmtDateTime(c.endedAt) : '—' }}</td>
              <td><span class="tag" :class="c.outcome === 'approved' ? 'ok' : c.outcome ? 'warn' : 'blue'">{{ c.outcome ? CLAIM_OUTCOME[c.outcome] : '进行中' }}</span></td>
              <td>{{ c.recordings }} 条</td>
              <td><RouterLink class="btn sm" :to="`/admin/recordings?packageId=${pkg.id}&recorderId=${c.workerId}&status=all`">查看</RouterLink></td>
            </tr>
          </tbody>
        </table>
      </template>
    </div>
  </div>
</template>

<style scoped>
.meta { display: flex; flex-wrap: wrap; gap: 6px 20px; font-size: 13px; margin-bottom: 12px; }
.meta span { color: var(--muted); margin-right: 6px; }
.review { border: 1px solid #bfdbfe; background: var(--accent-weak); border-radius: var(--radius-lg); padding: 12px 14px; margin-bottom: 12px; }
.review textarea { margin-top: 8px; resize: vertical; }
tr.marked td { background: var(--red-weak); }
tr.now td { background: #f8faff; }
.listen { margin-bottom: 8px; gap: 12px; }
.listen label { display: inline-flex; align-items: center; gap: 4px; color: var(--muted); cursor: pointer; }
.sub-title { font-size: 14px; margin: 20px 0 8px; }
</style>
