<script setup lang="ts">
/**
 * 任务包抽屉：逐句试听、历次领取记录；待审核的包在这里审核（通过 / 退回修改 / 作废重发），录制中的可以延期、收回。
 * 还没人领的包（传了 targets 时）可以调整：勾选句子移到别的包 / 新建包 / 移出到未分包，按每包 N 句拆分，删除包。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { del, get, patch, post, recordingAudioUrl } from '../lib/api';
import { useNow } from '../lib/now';
import { toast } from '../lib/toast';
import { CLAIM_OUTCOME, fmtDateTime, fmtHours, fmtLeft, leftUrgent, PACKAGE_STATUS, pkgName, UNPUBLISHED } from '../lib/types';
import ConfirmDialog from './ConfirmDialog.vue';
import Icon from './Icon.vue';
import SplitDialog from './SplitDialog.vue';
import { approvePackages, LowAccuracyError, lowAccuracyMessage } from '../lib/admin/approve';
import { isReturning, toastReturned, undoReturn, undoReturnInfo, undoReturnMessage, type UndoReturnInfo } from '../lib/admin/undoReturn';

interface Pkg {
  id: number; seq: number; name: string | null; published: boolean; size: number; status: string; batchId: number; regionId: number; province: string; city: string; county: string; workerName: string | null;
  claimedAt: string | null; deadlineAt: string | null; submittedAt: string | null; reviewedAt: string | null; reviewNote: string | null;
  returnedCount: number; reviewerName: string | null;
}
interface Item {
  id: number; seq: number; textDialect: string; textMandarin: string; status: string; recordingId: string | null;
  durationSec: number | null; voiceSec: number | null; forced: boolean | null; noiseScene: string | null; recordedAt: string | null;
  issues: Array<{ code: string; level: string; message: string }> | null; attempts: number; refSec: number | null;
}
interface Claim { id: number; claimedAt: string; endedAt: string | null; outcome: string | null; workerId: number; workerName: string; recordings: number }

/** 同批次的任务包（编辑时选“移到哪个包”用） */
interface Target { id: number; seq: number; size: number; status: string; regionId: number }
/** nextId：列表里下一个待审核的包（审核完可以直接打开它）；targets：传了才允许编辑还没人领的包 */
const props = defineProps<{ pkgId: number; nextId?: number | null; targets?: Target[] }>();
const emit = defineEmits<{ close: []; changed: []; open: [id: number] }>();
const now = useNow();
const pkg = ref<Pkg | null>(null);
const items = ref<Item[]>([]);
const claims = ref<Claim[]>([]);
const playing = ref<string | null>(null);
const marked = ref(new Set<number>());
const note = ref('');
const busy = ref(false);
/** 审核通过后提示“审核下一个” */
const showNext = ref(false);
/** 打回重录中的包：能不能撤销打回 */
const undo = ref<UndoReturnInfo | null>(null);

async function load() {
  let d: { package: Pkg; items: Item[]; claims: Claim[] };
  try {
    d = await get<{ package: Pkg; items: Item[]; claims: Claim[] }>(`/api/batches/packages/${props.pkgId}`);
  } catch (err) {
    // 已经打开过：多半是句子全部移走后包被自动删除了，直接关掉
    // 首次加载就失败：提示原因再关掉，免得抽屉一直空白
    if (!pkg.value) toast(`任务包加载失败：${(err as Error).message}`, 'bad');
    emit('close');
    return;
  }
  pkg.value = d.package;
  items.value = d.items;
  claims.value = d.claims;
  undo.value = isReturning(d.package) ? await undoReturnInfo(props.pkgId).catch(() => null) : null;
  marked.value = new Set();
  note.value = '';
}
onMounted(load);

/** ok 可以是函数：操作成功、重新加载后才计算提示文字（比如用接口返回的新截止时间） */
async function act(fn: () => Promise<unknown>, ok?: string | (() => string)): Promise<boolean> {
  busy.value = true;
  showNext.value = false;
  try {
    await fn();
    emit('changed');
    await load();
    const m = typeof ok === 'function' ? ok() : ok;
    if (m) toast(m);
    return true;
  } catch (err) {
    toast((err as Error).message, 'bad');
    return false;
  } finally {
    busy.value = false;
  }
}

// ---------- 确认弹窗（替代浏览器 confirm / prompt） ----------
interface Ask { title: string; message: string; okText?: string; danger?: boolean; hours?: boolean; rename?: boolean; run: () => Promise<unknown> }
const ask = ref<Ask | null>(null);
const hours = ref(12);
const nameInput = ref('');
function rename() {
  if (!pkg.value) return;
  nameInput.value = pkg.value.name ?? '';
  ask.value = {
    title: `给第 ${pkg.value.seq} 包改名`, message: '名字会显示在后台和兼职端；留空恢复为“第 N 包”。', okText: '保存', rename: true,
    run: () => act(() => patch(`/api/batches/packages/${props.pkgId}`, { name: nameInput.value.trim() }), nameInput.value.trim() ? '已改名' : '已恢复默认名称'),
  };
}
async function runAsk() {
  const a = ask.value;
  if (!a) return;
  await a.run();
  if (ask.value === a) ask.value = null;
}

const reviewing = computed(() => pkg.value?.status === 'submitted');
// ---------- 调整任务包（还没人领的包） ----------
const editable = computed(() => !!props.targets && pkg.value?.status === 'open');
const moveTo = ref<string>('new');
const moveOptions = computed(() => (props.targets ?? []).filter((t) => t.id !== props.pkgId && t.regionId === pkg.value?.regionId && t.status === 'open'));
const splitting = ref(false);
function pickAllItems(on: boolean) {
  marked.value = new Set(on ? items.value.map((i) => i.id) : []);
}
function moveSelected() {
  const n = marked.value.size;
  if (!n) return;
  const to = moveTo.value === 'new' ? 'new' : moveTo.value === '' ? null : Number(moveTo.value);
  const where = to === 'new' ? '新任务包' : to === null ? '未分包' : `第 ${moveOptions.value.find((t) => t.id === to)?.seq} 包`;
  const emptied = n === items.value.length;
  void act(() => post(`/api/batches/${pkg.value!.batchId}/sentences/move`, { sentenceIds: [...marked.value], to }),
    `已把 ${n} 句移到${where}${emptied ? '，这个包空了已自动删除' : ''}`);
}
function removePkg() {
  ask.value = {
    title: `删除第 ${pkg.value?.seq} 包？`, message: `包里的 ${items.value.length} 句会回到“未分包”，之后可以再放进别的包。`, okText: '删除', danger: true,
    run: async () => {
      busy.value = true;
      try {
        await del(`/api/batches/packages/${props.pkgId}`);
        toast('任务包已删除，句子回到未分包');
        emit('changed');
        emit('close');
      } catch (err) {
        toast((err as Error).message, 'bad');
      } finally {
        busy.value = false;
      }
    },
  };
}

/** 参考总时长（秒）：甲方给的每句预估时长之和 */
const refTotal = computed(() => items.value.reduce((a, i) => a + (i.refSec ?? 0), 0));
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

/**
 * 通过；方言文本正确率低于 95% 时先弹确认（可以取消后打回），确认后带 force 再通过。
 * then：通过后做什么（显示“下一个”或直接打开下一个包）
 */
async function approveChecked(okMsg: string, then: (ok: boolean) => void) {
  try {
    await approvePackages('/api/batches/packages/approve', [props.pkgId]);
    then(await act(async () => {}, okMsg));
  } catch (err) {
    if (!(err instanceof LowAccuracyError)) return toast((err as Error).message, 'bad');
    ask.value = {
      title: '方言文本正确率不达标，仍然通过？', message: lowAccuracyMessage(err, () => '本包'), okText: '仍然通过', danger: true,
      run: async () => then(await act(() => approvePackages('/api/batches/packages/approve', [props.pkgId], true), okMsg)),
    };
  }
}
const approve = () => approveChecked('已审核通过，时长已计入兼职', (ok) => { showNext.value = ok && !!props.nextId; });
/** 通过后直接打开下一个待审核的包 */
function approveNext() {
  const next = props.nextId;
  return approveChecked('已审核通过', (ok) => { if (ok && next) emit('open', next); });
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
  if (!marked.value.size && !note.value.trim()) return toast('请勾选要重录的句子，或写明退回原因', 'bad');
  ask.value = {
    title: `退回给 ${pkg.value?.workerName} 修改？`,
    message: `${marked.value.size ? `勾选的 ${marked.value.size} 句需要重录，` : ''}不限时，等兼职重录。点错了可以“撤销打回”。`, okText: '退回修改',
    run: async () => {
      if (await act(() => post(`/api/batches/packages/${props.pkgId}/return`, { sentenceIds: [...marked.value], note: note.value.trim() }))) {
        toastReturned('已退回', props.pkgId, async () => { emit('changed'); await load(); });
      }
    },
  };
}
function voidPkg() {
  ask.value = {
    title: '作废这个任务包？', message: '包里的录音全部作废、不计时长，任务包重新开放给其他人领取。', okText: '作废重发', danger: true,
    run: () => act(() => post(`/api/batches/packages/${props.pkgId}/void`), '已作废，任务包重新开放'),
  };
}
/** 后端把延期限制在 0.01～72 小时，超出会被悄悄截断，所以前端先拦住 */
const MAX_EXTEND_HOURS = 72;
const hoursOk = computed(() => typeof hours.value === 'number' && hours.value > 0 && hours.value <= MAX_EXTEND_HOURS);
function extend() {
  hours.value = 12;
  ask.value = {
    title: '延长截止时间', message: `${pkg.value?.workerName} 的截止时间：${fmtDateTime(pkg.value?.deadlineAt ?? null)}`, okText: '延期', hours: true,
    run: () => {
      const h = hours.value;
      let deadlineAt: string | null = null;
      return act(async () => {
        // 接口返回 { deadlineAt }：用它显示新的截止时间
        deadlineAt = (await post<{ deadlineAt: string }>(`/api/batches/packages/${props.pkgId}/extend`, { hours: h })).deadlineAt ?? null;
      }, () => `已延期 ${h} 小时，新的截止时间 ${fmtDateTime(deadlineAt ?? pkg.value?.deadlineAt ?? null)}`);
    },
  };
}
function undoPkg() {
  const i = undo.value;
  if (!i?.ok) return;
  ask.value = {
    title: '撤销这次打回？', message: undoReturnMessage(i, pkg.value?.workerName), okText: '撤销打回',
    run: () => act(() => undoReturn(props.pkgId)),
  };
}
function reclaim() {
  ask.value = {
    title: `收回 ${pkg.value?.workerName} 领的任务包？`, message: '已录的不计时长（后台仍可查看），其他人可以重新领取。', okText: '收回', danger: true,
    run: () => act(() => post(`/api/batches/packages/${props.pkgId}/reclaim`), '已收回'),
  };
}
const itemState = (it: Item) => (it.status !== 'done' ? ['未录', ''] : it.forced ? ['强制提交', 'warn'] : ['已录', 'ok']);
/** 调整模式下“状态/时长/录制次数”都是空的，不显示 */
const cols = computed(() => (editable.value ? 4 : reviewing.value ? 8 : 7));
</script>

<template>
  <div class="drawer-mask" @click="emit('close')" />
  <div class="drawer">
    <div class="drawer-head">
      <div v-if="pkg">
        <b>{{ pkg.city || pkg.province }} · {{ pkg.county }} · {{ pkgName(pkg) }}</b>
        <button class="icon-btn" title="改名" @click="rename"><Icon name="edit" /></button>
        <span v-if="pkg.status === 'open' && !pkg.published" class="tag" :class="UNPUBLISHED.tone" style="margin-left: 4px">{{ UNPUBLISHED.label }}</span>
        <span v-else class="tag" :class="PACKAGE_STATUS[pkg.status]?.tone" style="margin-left: 4px">{{ PACKAGE_STATUS[pkg.status]?.label }}</span>
        <div class="small muted" style="margin-top: 2px">
          <template v-if="editable"><template v-if="pkg.name">第 {{ pkg.seq }} 包 · </template>共 {{ items.length }} 句<template v-if="refTotal"> · 参考总时长 {{ fmtHours(refTotal) }}</template> · 还没人领取</template>
          <template v-else>{{ pkg.workerName ?? '未领取' }} · {{ items.filter((i) => i.status === 'done').length }}/{{ pkg.size }} 句 · {{ fmtHours(totals.duration) }}<template v-if="totals.forced"> · 强制提交 {{ totals.forced }}</template></template>
        </div>
      </div>
      <div class="row">
        <RouterLink v-if="pkg && !editable" class="btn sm" :to="`/admin/review/${pkg.id}`"><Icon name="check" /> 打开审核页</RouterLink>
        <RouterLink v-if="pkg && !editable" class="btn sm" :to="`/admin/recordings?batchId=${pkg.batchId}&packageId=${pkg.id}&status=all`">全部录音记录</RouterLink>
        <button class="btn sm" @click="emit('close')"><Icon name="x" /></button>
      </div>
    </div>

    <div v-if="pkg" class="drawer-body">
      <div v-if="!editable" class="meta">
        <div v-if="pkg.claimedAt"><span>领取</span>{{ fmtDateTime(pkg.claimedAt) }}</div>
        <div v-if="pkg.status === 'claimed' && !pkg.deadlineAt"><span>截止</span><b class="warn">审核退回重录，不限时（不会超时释放）</b></div>
        <div v-else-if="pkg.status === 'claimed'"><span>截止</span><b :class="leftUrgent(pkg.deadlineAt, now) ? 'bad' : ''">{{ fmtDateTime(pkg.deadlineAt) }}（剩 {{ fmtLeft(pkg.deadlineAt, now) }}）</b></div>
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
        <button v-if="pkg.deadlineAt" class="btn sm" :disabled="busy" @click="extend"><Icon name="clock" /> 延期</button>
        <button v-if="undo" class="btn sm" :disabled="busy || !undo.ok" :title="undo.ok ? '审核点错了：恢复到打回前的状态' : undo.reason" @click="undoPkg">撤销打回</button>
        <span v-if="undo && !undo.ok" class="small muted">{{ undo.reason }}</span>
        <button class="btn sm danger" :disabled="busy" @click="reclaim">收回</button>
      </div>
      <p v-if="showNext && nextId" class="banner ok row between">
        <span>已审核通过</span>
        <button class="btn sm primary" @click="emit('open', nextId!)">审核下一个 →</button>
      </p>

      <div v-if="editable" class="edit-tip">
        <Icon name="edit" />
        <span class="grow">勾选句子后可以移到别的任务包、新建任务包或移出到未分包；也可以把整个包按每包 N 句拆开。</span>
        <button class="btn sm" :disabled="busy || items.length < 2" @click="splitting = true">拆分</button>
        <button class="btn sm danger" :disabled="busy" @click="removePkg">删除包</button>
      </div>

      <div v-if="playable.length" class="row listen">
        <button class="btn sm" @click="autoNext = true; play(playable[0])"><Icon name="play" /> 从第 1 句连续试听</button>
        <label class="small"><input v-model="autoNext" type="checkbox" /> 播完自动播下一句</label>
        <button v-if="playing" class="btn sm" @click="play(null)">停止</button>
      </div>

      <table class="grid" :class="{ editing: editable }">
        <thead>
          <tr>
            <th v-if="editable" class="ck"><input type="checkbox" :checked="items.length > 0 && marked.size === items.length" :indeterminate.prop="marked.size > 0 && marked.size < items.length" title="全选" @change="pickAllItems(($event.target as HTMLInputElement).checked)" /></th>
            <th v-if="reviewing">重录</th><th class="num">#</th><th>方言文本</th><th class="ref" title="甲方需求包里每句的预估时长">参考时长</th>
            <template v-if="!editable"><th>状态</th><th>时长</th><th>录制次数</th><th></th></template>
          </tr>
        </thead>
        <tbody>
          <template v-for="(it, idx) in items" :key="it.id">
            <tr :class="{ marked: reviewing && marked.has(it.id), picked: editable && marked.has(it.id), now: playing && playing === it.recordingId, clickable: editable }" :data-rec="it.recordingId ?? undefined" @click="editable && toggle(it.id)">
              <td v-if="editable" class="ck"><input type="checkbox" :checked="marked.has(it.id)" @click.stop @change="toggle(it.id)" /></td>
              <td v-if="reviewing"><input type="checkbox" :checked="marked.has(it.id)" :disabled="!it.recordingId" @change="toggle(it.id)" /></td>
              <td class="num">{{ idx + 1 }}</td>
              <td>
                <div class="txt">{{ it.textDialect }}</div>
                <div class="small muted">{{ it.textMandarin }}</div>
                <div v-for="i in (it.issues ?? []).filter((x) => x.level === 'block')" :key="i.code" class="warn small">{{ i.message }}</div>
              </td>
              <td class="ref">{{ it.refSec ? `${it.refSec}s` : '—' }}</td>
              <template v-if="!editable">
                <td><span class="tag" :class="itemState(it)[1]">{{ itemState(it)[0] }}</span><div v-if="it.noiseScene === '有噪音'" class="small muted">有噪音</div></td>
                <td>{{ it.durationSec ? `${it.durationSec.toFixed(1)}s` : '' }}</td>
                <td>{{ it.attempts || '' }}</td>
                <td><button v-if="it.recordingId" class="btn sm" :class="{ primary: playing === it.recordingId }" @click="play(playing === it.recordingId ? null : it.recordingId)"><Icon name="play" /></button></td>
              </template>
            </tr>
            <tr v-if="playing && playing === it.recordingId"><td :colspan="cols"><audio :src="recordingAudioUrl(it.recordingId!)" controls autoplay style="width: 100%" @ended="onEnded" /></td></tr>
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

    <!-- 勾选句子后出现的操作条 -->
    <Transition name="slide">
      <div v-if="editable && marked.size" class="action-bar">
        <span class="count">已选 <b>{{ marked.size }}</b> 句</span>
        <button class="link" @click="marked = new Set()">取消选择</button>
        <span class="grow" />
        <span class="small muted">移到</span>
        <select v-model="moveTo" class="input">
          <option value="new">＋ 新建任务包</option>
          <option v-for="t in moveOptions" :key="t.id" :value="String(t.id)">第 {{ t.seq }} 包（现有 {{ t.size }} 句）</option>
          <option value="">未分包（暂存）</option>
        </select>
        <button class="btn primary" :disabled="busy" @click="moveSelected">移动</button>
      </div>
    </Transition>
  </div>

  <SplitDialog v-if="splitting && pkg" :pkg="{ ...pkg, size: items.length }" @close="splitting = false" @done="emit('changed'); load()" />
  <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="busy" :ok-disabled="ask.hours && !hoursOk" @confirm="runAsk" @cancel="ask = null">
    <input v-if="ask.rename" v-model="nameInput" class="input" maxlength="50" :placeholder="`第 ${pkg?.seq} 包`" autofocus />
    <div v-if="ask.hours" class="row hours">
      <button v-for="h in [6, 12, 24, 48]" :key="h" class="btn sm" :class="{ primary: hours === h }" @click="hours = h">{{ h }} 小时</button>
      <input v-model.number="hours" type="number" min="0.01" :max="MAX_EXTEND_HOURS" step="any" class="input" :class="{ invalid: !hoursOk }" />
    </div>
    <p v-if="ask.hours && !hoursOk" class="small bad" style="margin: 6px 0 0">{{ hours > MAX_EXTEND_HOURS ? `一次最多延期 ${MAX_EXTEND_HOURS} 小时` : '请输入大于 0 的小时数' }}</p>
  </ConfirmDialog>
</template>

<style scoped>
.meta { display: flex; flex-wrap: wrap; gap: 6px 20px; font-size: 13px; margin-bottom: 12px; }
.meta span { color: var(--muted); margin-right: 6px; }
.review { border: 1px solid #bfdbfe; background: var(--accent-weak); border-radius: var(--radius-lg); padding: 12px 14px; margin-bottom: 12px; }
.review textarea { margin-top: 8px; resize: vertical; }
.edit-tip { display: flex; align-items: center; gap: 10px; padding: 10px 12px; margin-bottom: 12px; border-radius: var(--radius-lg); background: var(--accent-weak); color: var(--ink-2); font-size: 13px; }
.edit-tip :deep(svg) { color: var(--accent); flex: none; }
tr.marked td { background: var(--red-weak); }
tr.picked td { background: var(--accent-weak); }
tr.now td { background: #f8faff; }
tr.clickable { cursor: pointer; }
tr.clickable:hover:not(.picked) td { background: #f9fafb; }
.grid .ck { width: 32px; }
.grid .num { width: 36px; color: var(--faint); font-variant-numeric: tabular-nums; }
.grid.editing td { padding-top: 9px; padding-bottom: 9px; }
.txt { color: var(--ink); line-height: 1.5; }
.listen { margin-bottom: 8px; gap: 12px; }
.listen label { display: inline-flex; align-items: center; gap: 4px; color: var(--muted); cursor: pointer; }
.sub-title { font-size: 14px; margin: 20px 0 8px; }
.grid .ref { width: 72px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.icon-btn { border: 0; background: none; color: var(--faint); padding: 2px 4px; margin-left: 2px; border-radius: 4px; vertical-align: middle; }
.icon-btn:hover { background: #f3f4f6; color: var(--accent); }
.icon-btn :deep(svg) { width: 14px; height: 14px; }
.action-bar { display: flex; align-items: center; gap: 10px; padding: 12px 18px; border-top: 1px solid var(--line); background: #fff; box-shadow: 0 -6px 16px rgba(15, 23, 42, .06); }
.action-bar .count { font-size: 14px; }
.action-bar .count b { color: var(--accent); font-size: 16px; }
.action-bar select { width: auto; min-width: 180px; height: 36px; margin: 0; padding: 0 10px; }
.link { border: 0; background: none; color: var(--muted); font-size: 13px; padding: 0; text-decoration: underline; text-underline-offset: 2px; }
.link:hover { color: var(--accent); }
.slide-enter-active, .slide-leave-active { transition: all .18s ease; }
.slide-enter-from, .slide-leave-to { opacity: 0; transform: translateY(12px); }
.hours { flex-wrap: wrap; }
.hours .input { width: 90px; height: 28px; margin: 0; padding: 0 8px; }
</style>
