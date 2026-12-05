<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { del, get, patch, post } from '../../lib/api';
import { useNow } from '../../lib/now';
import { fmtDateTime, fmtHours, fmtLeft, leftUrgent, PACKAGE_STATUS } from '../../lib/types';
import Icon from '../../components/Icon.vue';
import PackageDrawer from '../../components/PackageDrawer.vue';
import Pager from '../../components/Pager.vue';

interface Batch { id: number; name: string; phase: string; status: 'draft' | 'published' | 'closed'; packageSize: number; createdAt: string }
interface Pkg {
  id: number; seq: number; size: number; status: 'open' | 'claimed' | 'submitted' | 'approved'; claimedAt: string | null; submittedAt: string | null;
  deadlineAt: string | null; reviewedAt: string | null; returnedCount: number; lostClaims: number;
  regionId: number; province: string; city: string; county: string; dialect: string;
  workerId: number | null; workerName: string | null; orgName: string | null; recorded: number; forced: number; durationSec: number;
}
interface Loose { id: number; seq: number; regionId: number; textDialect: string; textMandarin: string; province: string; city: string; county: string }
interface ExportPreview { totals: { audio: number; durationSec: number; voiceSec: number; bytes: number; forced: number; skippedForced: number }; counties: Array<{ name: string; area: string; audio: number; durationSec: number; forced: number }> }
interface ExportRow { id: number; status: string; createdAt: string; audioCount: number; bytes: number; progress: number; error: string | null; createdBy: string; batchId: number | null; options: { onlyNew?: boolean } }

const route = useRoute();
const router = useRouter();
const now = useNow();
const id = Number(route.params.id);
const batch = ref<Batch | null>(null);
const pkgs = ref<Pkg[]>([]);
/** 未分包的句子（从任务包里移出来的） */
const loose = ref<Loose[]>([]);
const error = ref('');
const countyFilter = ref('');
const statusFilter = ref('');

const BATCH_STATUS = { draft: ['未发布', ''], published: ['已发布', 'ok'], closed: ['已结束', 'warn'] } as const;

async function load() {
  try {
    const d = await get<{ batch: Batch; packages: Pkg[]; unassigned: Loose[] }>(`/api/batches/${id}`);
    batch.value = d.batch;
    pkgs.value = d.packages;
    loose.value = d.unassigned ?? [];
    loosePicked.value = new Set([...loosePicked.value].filter((x) => loose.value.some((l) => l.id === x)));
  } catch (err) {
    error.value = (err as Error).message;
  }
  await loadLabel();
}

// ---------- 标注平台：审核通过的录音自动推成待标注任务 ----------
interface LabelStatus { ready: boolean; projectId: number | null; synced: number; pending: number; url: string | null; labelUrl: string }
const label = ref<LabelStatus | null>(null);
const labelMsg = ref('');
async function loadLabel() {
  label.value = await get<LabelStatus>(`/api/batches/${id}/label`).catch(() => null);
}
async function labelSync() {
  labelMsg.value = '';
  try {
    const r = await post<{ created: number }>(`/api/batches/${id}/label-sync`, {});
    labelMsg.value = `已补推 ${r.created} 条`;
    await loadLabel();
  } catch (err) {
    labelMsg.value = (err as Error).message;
  }
}

const counties = computed(() => [...new Map(pkgs.value.map((p) => [p.regionId, `${p.city || p.province} · ${p.county}`])).entries()]);
const shown = computed(() => pkgs.value.filter((p) => (!countyFilter.value || p.regionId === Number(countyFilter.value)) && (!statusFilter.value || p.status === statusFilter.value)));
const page = ref(1);
const PAGE = 50;
watch([countyFilter, statusFilter], () => (page.value = 1));
const paged = computed(() => shown.value.slice((page.value - 1) * PAGE, page.value * PAGE));
const stats = computed(() => {
  const s = { sentences: 0, recorded: 0, forced: 0, duration: 0, open: 0, claimed: 0, submitted: 0, approved: 0, workers: new Set<number>() };
  for (const p of pkgs.value) {
    s.sentences += p.size;
    s.recorded += p.recorded;
    s.forced += p.forced;
    s.duration += p.durationSec;
    s[p.status]++;
    if (p.workerId) s.workers.add(p.workerId);
  }
  return s;
});

async function rename() {
  const n = prompt('批次名称（也是导出语音包的顶层目录名）', batch.value?.name ?? '');
  if (!n || !n.trim()) return;
  await patch(`/api/batches/${id}`, { name: n.trim() });
  await load();
}

async function remove() {
  if (!confirm(`删除批次“${batch.value?.name}”？任务包和句子一起删除，不能恢复。`)) return;
  try {
    await del(`/api/batches/${id}`);
    await router.replace('/admin/batches');
  } catch (err) {
    alert((err as Error).message);
  }
}

async function setStatus(status: Batch['status']) {
  const label = { published: '发布（对应区县的兼职就能看到并抢单）', closed: '结束（兼职不能再领新的包，已领的可以继续录完）', draft: '撤回为未发布' }[status];
  if (!confirm(`确定${label}？`)) return;
  await post(`/api/batches/${id}/status`, { status });
  await load();
}

// ---------- 任务包抽屉、批量审核 ----------
const drawerId = ref<number | null>(null);
const picked = ref(new Set<number>());
/** 当前列表里它后面的下一个待审核包 */
function nextOf(id: number) {
  const list = shown.value;
  const i = list.findIndex((p) => p.id === id);
  const other = (p: Pkg) => p.status === 'submitted' && p.id !== id;
  return (list.slice(i + 1).find(other) ?? list.find(other))?.id ?? null;
}
const pickable = computed(() => paged.value.filter((p) => p.status === 'submitted'));
function pick(id: number) {
  const s = new Set(picked.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  picked.value = s;
}
function pickAll(on: boolean) {
  picked.value = new Set(on ? pickable.value.map((p) => p.id) : []);
}
async function approvePicked() {
  if (!confirm(`批量通过选中的 ${picked.value.size} 个任务包？建议先抽查试听。`)) return;
  try {
    await post('/api/batches/packages/approve', { ids: [...picked.value] });
    picked.value = new Set();
    await load();
    await loadExportPreview();
  } catch (err) {
    alert((err as Error).message);
  }
}

// ---------- 调整任务包：拆分、未分包的句子 ----------
async function splitPkg(p: Pkg) {
  const n = prompt(`${p.county} 第 ${p.seq} 包有 ${p.size} 句，按每包几句拆分？（按顺序，前面的留在本包，其余依次建新包）`, String(Math.ceil(p.size / 2)));
  if (!n) return;
  try {
    const r = await post<{ created: number }>(`/api/batches/packages/${p.id}/split`, { size: Number(n) });
    await load();
    alert(`已拆分，新建了 ${r.created} 个任务包`);
  } catch (err) {
    alert((err as Error).message);
  }
}
const loosePicked = ref(new Set<number>());
const looseTo = ref('new');
/** 选中的未分包句子所在区县（只能放进同一区县的包） */
const looseRegion = computed(() => {
  const r = new Set(loose.value.filter((l) => loosePicked.value.has(l.id)).map((l) => l.regionId));
  return r.size === 1 ? [...r][0] : null;
});
const looseTargets = computed(() => pkgs.value.filter((p) => p.status === 'open' && p.regionId === looseRegion.value));
const looseGroups = computed(() => [...new Map(loose.value.map((l) => [l.regionId, `${l.city || l.province} · ${l.county}`])).entries()]
  .map(([rid, name]) => ({ rid, name, items: loose.value.filter((l) => l.regionId === rid) })));
function pickLoose(lid: number) {
  const s = new Set(loosePicked.value);
  if (s.has(lid)) s.delete(lid);
  else s.add(lid);
  loosePicked.value = s;
}
function pickLooseGroup(rid: number, on: boolean) {
  const s = new Set([...loosePicked.value].filter((x) => loose.value.find((l) => l.id === x)?.regionId === rid));
  for (const l of loose.value) if (l.regionId === rid) on ? s.add(l.id) : s.delete(l.id);
  loosePicked.value = s;
}
async function placeLoose() {
  if (looseRegion.value === null) return alert('请勾选同一个区县的句子');
  const to = looseTo.value === 'new' || !looseTargets.value.some((p) => String(p.id) === looseTo.value) ? 'new' : Number(looseTo.value);
  try {
    await post(`/api/batches/${id}/sentences/move`, { sentenceIds: [...loosePicked.value], to });
    loosePicked.value = new Set();
    await load();
  } catch (err) {
    alert((err as Error).message);
  }
}

// ---------- 导出语音包 ----------
const exp = reactive({ onlyNew: true, includeForced: true, reviewedOnly: true, timing: 'voice' as 'voice' | 'file' });
const expPreview = ref<ExportPreview | null>(null);
const exportsList = ref<ExportRow[]>([]);
const expMsg = ref('');
let timer: number | undefined;

async function loadExportPreview() {
  expPreview.value = await get<ExportPreview>(`/api/batches/${id}/export/preview?onlyNew=${exp.onlyNew}&includeForced=${exp.includeForced}&reviewedOnly=${exp.reviewedOnly}&timing=${exp.timing}`);
}
async function loadExports() {
  exportsList.value = (await get<ExportRow[]>('/api/exports?kind=batch')).filter((e) => e.batchId === id);
  window.clearTimeout(timer);
  if (exportsList.value.some((e) => e.status === 'running')) timer = window.setTimeout(async () => { await loadExports(); await loadExportPreview(); }, 1500);
}
watch(exp, loadExportPreview);
async function doExport() {
  expMsg.value = '';
  try {
    await post(`/api/batches/${id}/export`, { ...exp });
    await loadExports();
  } catch (err) {
    expMsg.value = (err as Error).message;
  }
}

onMounted(async () => {
  await load();
  await Promise.all([loadExportPreview(), loadExports()]);
});
onBeforeUnmount(() => window.clearTimeout(timer));

const fmtTime = fmtDateTime;
const toExport = () => document.getElementById('export')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
const mb = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
</script>

<template>
  <div v-if="batch">
    <RouterLink class="back small" to="/admin/batches"><Icon name="back" /> 需求批次</RouterLink>
    <div class="page-head">
      <div>
        <h1>{{ batch.name }} <button class="btn sm" title="改名" @click="rename">改名</button> <span class="tag" :class="BATCH_STATUS[batch.status][1]">{{ BATCH_STATUS[batch.status][0] }}</span></h1>
        <div class="sub">{{ batch.phase }} · 每包 {{ batch.packageSize }} 句 · {{ counties.length }} 个区县 · {{ pkgs.length }} 个任务包</div>
      </div>
      <div class="row">
        <button class="btn" title="跳到页面底部的导出面板" @click="toExport"><Icon name="download" /> 导出语音包</button>
        <button v-if="batch.status !== 'published'" class="btn primary" @click="setStatus('published')">发布</button>
        <button v-if="batch.status === 'published'" class="btn" @click="setStatus('closed')">结束</button>
        <button v-if="batch.status === 'published'" class="btn" @click="setStatus('draft')">撤回</button>
        <button v-if="stats.recorded === 0" class="btn danger" title="还没有录音的批次才能删除" @click="remove">删除</button>
      </div>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>

    <div class="stat-row">
      <div class="stat"><div class="label">任务包 待领 / 录制中</div><div class="value">{{ stats.open }} / {{ stats.claimed }}</div></div>
      <div class="stat clickable" :class="{ hot: stats.submitted }" @click="statusFilter = 'submitted'"><div class="label">待审核</div><div class="value">{{ stats.submitted }}<small>包</small></div></div>
      <div class="stat"><div class="label">已通过</div><div class="value ok">{{ stats.approved }}<small>/ {{ pkgs.length }} 包</small></div></div>
      <div class="stat"><div class="label">录制进度</div><div class="value">{{ stats.recorded }}<small>/ {{ stats.sentences }} 句</small></div><div v-if="loose.length" class="small warn">另有 {{ loose.length }} 句未分包</div></div>
      <div class="stat"><div class="label">强制提交</div><div class="value">{{ stats.forced }}<small>句</small></div></div>
      <div class="stat"><div class="label">录音时长</div><div class="value">{{ fmtHours(stats.duration) }}</div></div>
      <div class="stat"><div class="label">参与兼职</div><div class="value">{{ stats.workers.size }}<small>人</small></div></div>
    </div>

    <p v-if="label?.ready" class="banner ok label-bar">
      <Icon name="check" />
      <span class="grow">标注平台：审核通过的录音自动推成待标注任务，已推送 <b>{{ label.synced }}</b> 条<template v-if="label.pending">，<b class="warn-text">{{ label.pending }}</b> 条待推送</template>。{{ labelMsg }}</span>
      <button v-if="label.pending" class="btn sm" @click="labelSync">补推</button>
      <a v-if="label.url" class="btn sm primary" :href="label.url" target="_blank" rel="noopener">打开标注项目</a>
    </p>

    <div class="panel">
      <div class="panel-head">
        <b>任务包</b>
        <div class="row">
          <button v-if="picked.size" class="btn sm primary" @click="approvePicked"><Icon name="check" /> 批量通过（{{ picked.size }}）</button>
          <button class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button>
        </div>
      </div>
      <div class="toolbar">
        <select v-model="countyFilter" class="input"><option value="">全部区县</option><option v-for="[rid, n] in counties" :key="rid" :value="rid">{{ n }}</option></select>
        <select v-model="statusFilter" class="input"><option value="">全部状态</option><option v-for="(v, k) in PACKAGE_STATUS" :key="k" :value="k">{{ v.label }}</option></select>
        <span class="small muted">{{ shown.length }} 个</span>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr>
            <th style="width: 28px"><input type="checkbox" :disabled="!pickable.length" :checked="pickable.length > 0 && pickable.every((p) => picked.has(p.id))" title="全选本页待审核的" @change="pickAll(($event.target as HTMLInputElement).checked)" /></th>
            <th>区县</th><th>包</th><th>状态</th><th>领取人</th><th>进度</th><th>强制提交</th><th>录音时长</th><th>时间</th><th></th>
          </tr></thead>
          <tbody>
            <tr v-for="p in paged" :key="p.id" class="clickable" @click="drawerId = p.id">
              <td @click.stop><input v-if="p.status === 'submitted'" type="checkbox" :checked="picked.has(p.id)" @change="pick(p.id)" /></td>
              <td>{{ p.city || p.province }} · <b>{{ p.county }}</b></td>
              <td>第 {{ p.seq }} 包 <span class="muted small">{{ p.size }} 句</span></td>
              <td>
                <span class="tag" :class="PACKAGE_STATUS[p.status].tone">{{ PACKAGE_STATUS[p.status].label }}</span>
                <div v-if="p.returnedCount || p.lostClaims" class="small muted">{{ [p.returnedCount ? `退回 ${p.returnedCount} 次` : '', p.lostClaims ? `释放 ${p.lostClaims} 次` : ''].filter(Boolean).join(' · ') }}</div>
              </td>
              <td>{{ p.workerName ?? '—' }}<div v-if="p.orgName" class="small muted">{{ p.orgName }}</div></td>
              <td style="min-width: 140px"><div class="row"><div class="progress grow"><div :style="{ width: `${p.size ? (p.recorded / p.size) * 100 : 0}%` }" /></div><span class="small">{{ p.recorded }}/{{ p.size }}</span></div></td>
              <td :class="p.forced ? 'warn' : 'muted'">{{ p.forced || '—' }}</td>
              <td>{{ p.durationSec ? fmtHours(p.durationSec) : '—' }}</td>
              <td class="small">
                <template v-if="p.status === 'claimed'"><span :class="leftUrgent(p.deadlineAt, now) ? 'bad' : 'muted'">剩 {{ fmtLeft(p.deadlineAt, now) }}</span></template>
                <template v-else-if="p.status === 'submitted'"><span class="muted">提交于 {{ fmtTime(p.submittedAt) }}</span></template>
                <template v-else-if="p.status === 'approved'"><span class="muted">通过于 {{ fmtTime(p.reviewedAt) }}</span></template>
              </td>
              <td class="nowrap">
                <button v-if="p.status === 'open' && p.size > 1" class="btn sm" title="按每包 N 句拆成几个包" @click.stop="splitPkg(p)">拆分</button>
                <button class="btn sm" :class="{ primary: p.status === 'submitted' }" @click.stop="drawerId = p.id">{{ p.status === 'submitted' ? '审核' : p.status === 'open' ? '调整' : '查看' }}</button>
              </td>
            </tr>
            <tr v-if="!shown.length"><td colspan="10" class="empty">没有符合条件的任务包</td></tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="shown.length > PAGE" v-model:page="page" :size="PAGE" :total="shown.length" />
    </div>

    <div v-if="loose.length" class="panel">
      <div class="panel-head">
        <b>未分包的句子（{{ loose.length }} 句）</b>
        <div class="row">
          <span class="small">已选 {{ loosePicked.size }} 句，放进</span>
          <select v-model="looseTo" class="input" style="width: auto; height: 30px; margin: 0" :disabled="looseRegion === null">
            <option value="new">新建任务包</option>
            <option v-for="p in looseTargets" :key="p.id" :value="String(p.id)">第 {{ p.seq }} 包（{{ p.size }} 句）</option>
          </select>
          <button class="btn sm primary" :disabled="looseRegion === null" @click="placeLoose">确定</button>
        </div>
      </div>
      <div class="panel-body">
        <p class="small muted" style="margin-top: 0">从任务包里移出来的句子在这里，兼职看不到。勾选同一个区县的句子，放进已有的任务包（还没人领的）或新建一个任务包。</p>
        <div v-for="g in looseGroups" :key="g.rid" style="margin-bottom: 10px">
          <label class="row small"><input type="checkbox" :checked="g.items.every((l) => loosePicked.has(l.id))" @change="pickLooseGroup(g.rid, ($event.target as HTMLInputElement).checked)" /> <b>{{ g.name }}</b>（{{ g.items.length }} 句）</label>
          <table class="grid">
            <tbody>
              <tr v-for="l in g.items" :key="l.id" class="clickable" :class="{ picked: loosePicked.has(l.id) }" @click="pickLoose(l.id)">
                <td style="width: 28px"><input type="checkbox" :checked="loosePicked.has(l.id)" @click.stop @change="pickLoose(l.id)" /></td>
                <td>{{ l.textDialect }}<div class="small muted">{{ l.textMandarin }}</div></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="panel">
      <div id="export" class="panel-head"><b>导出语音包（给标注平台）</b></div>
      <div class="panel-body">
        <p class="small muted" style="margin-top: 0">按甲方需求包的目录回填 <span class="mono">*_metadata.jsonl</span>（填上音频文件名、时间戳、发音人性别年龄等），附音频和《拾音明细.csv》（兼职、任务包、是否强制提交）。交付格式在标注平台里处理。</p>
        <div class="row">
          <label class="row small"><input v-model="exp.reviewedOnly" type="checkbox" /> 只导出审核通过的任务包</label>
          <label class="row small"><input v-model="exp.onlyNew" type="checkbox" /> 只导出上次之后新增的</label>
          <label class="row small"><input v-model="exp.includeForced" type="checkbox" /> 包含强制提交的</label>
          <label class="row small" title="甲方 PDF 默认“只标有效发声段”">时间戳口径
            <select v-model="exp.timing" class="input" style="width: auto; height: 30px; padding: 0 8px; margin: 0; font-size: 13px">
              <option value="voice">只标有效发声段（甲方默认）</option>
              <option value="file">覆盖整个文件</option>
            </select>
          </label>
        </div>
        <p v-if="expPreview" class="small">
          将导出 <b>{{ expPreview.totals.audio }}</b> 条，音频文件总长 {{ fmtHours(expPreview.totals.durationSec) }}、有效发声 {{ fmtHours(expPreview.totals.voiceSec) }}，约 {{ mb(expPreview.totals.bytes) }}<template v-if="expPreview.totals.forced">，其中强制提交 {{ expPreview.totals.forced }} 条</template><template v-if="expPreview.totals.skippedForced">（未包含强制提交 {{ expPreview.totals.skippedForced }} 条）</template>
        </p>
        <p class="small muted" style="margin-top: -4px">
          <template v-if="exp.timing === 'voice'">jsonl 里 start_time / end_time 是文件中有效发声段的起止，duration = 有效发声时长（不含首尾约 0.1～0.5 秒静音），所以 end_time 会大于 duration、duration 会小于 wav 文件长度。</template>
          <template v-else>jsonl 里 start_time = 0，end_time = duration = wav 文件长度（含首尾静音）。</template>
        </p>
        <p v-if="expPreview?.counties.some((c) => !c.area)" class="banner warn">
          {{ expPreview.counties.filter((c) => !c.area).map((c) => c.name).join('、') }} 还没配置片区，导出的 area 会是空的。
          <RouterLink to="/admin/regions">去配置片区</RouterLink>（配置后重新生成即可）
        </p>
        <button class="btn primary" :disabled="!expPreview?.totals.audio" @click="doExport"><Icon name="download" /> 生成语音包</button>
        <span v-if="expMsg" class="error small" style="margin-left: 8px">{{ expMsg }}</span>
        <table v-if="exportsList.length" class="grid" style="margin-top: 12px">
          <thead><tr><th>编号</th><th>时间</th><th>范围</th><th>条数</th><th>大小</th><th>状态</th><th>操作人</th><th></th></tr></thead>
          <tbody>
            <tr v-for="e in exportsList" :key="e.id">
              <td>#{{ e.id }}</td>
              <td class="small">{{ fmtTime(e.createdAt) }}</td>
              <td class="small">{{ e.options.onlyNew ? '新增' : '全部' }}</td>
              <td>{{ e.audioCount }}</td>
              <td>{{ e.bytes ? mb(e.bytes) : '' }}</td>
              <td><span class="tag" :class="e.status === 'done' ? 'ok' : e.status === 'failed' ? 'bad' : 'blue'">{{ { running: `生成中 ${Math.round(e.progress * 100)}%`, done: '已完成', failed: '失败', voided: '已作废' }[e.status] }}</span><div v-if="e.error" class="bad small">{{ e.error }}</div></td>
              <td class="small">{{ e.createdBy }}</td>
              <td><a v-if="e.status === 'done'" class="btn sm primary" :href="`/api/exports/${e.id}/download`"><Icon name="download" /> 下载</a></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <PackageDrawer v-if="drawerId" :key="drawerId" :pkg-id="drawerId" :next-id="nextOf(drawerId)" :targets="pkgs" @close="drawerId = null" @changed="load(); loadExportPreview()" @open="drawerId = $event" />
  </div>
</template>

<style scoped>
.back { display: inline-flex; align-items: center; gap: 2px; margin-bottom: 6px; }
h1 .tag { vertical-align: middle; margin-left: 6px; }
.stat.clickable { cursor: pointer; }
.stat.hot { border-color: #fcd34d; background: var(--amber-weak); }
.stat.hot .value { color: var(--amber); }
.stat .value.ok { color: var(--green); }
.label-bar { display: flex; align-items: center; gap: 8px; }
.label-bar .grow { flex: 1; }
.warn-text { color: var(--warn, #d97706); }
.nowrap { white-space: nowrap; }
tr.picked td { background: var(--accent-weak); }
</style>
