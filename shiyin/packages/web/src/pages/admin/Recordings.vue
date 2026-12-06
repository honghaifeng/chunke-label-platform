<script setup lang="ts">
/**
 * 语音明细：按批次 → 区县 → 任务包逐级筛选，另可按组织、兼职、状态、强制提交、是否导出、日期、关键字筛选。
 * 服务端分页；筛选条件写在网址里，从别的页面（任务包、兼职）跳过来能直接带上条件，刷新也不丢。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { get, recordingAudioUrl } from '../../lib/api';
import { fmtDateTime, fmtHours, GENDER_LABEL, PACKAGE_STATUS, RECORDING_STATUS } from '../../lib/types';
import Icon from '../../components/Icon.vue';
import Pager from '../../components/Pager.vue';

interface Row {
  id: string; status: string; voiceSec: number; durationSec: number; noiseScene: string; createdAt: string; exportedAt: string | null; forced: boolean;
  seq: number; lineNo: number | null; textDialect: string; textMandarin: string; speakerCode: string; gender: string; age: number;
  recorderId: number; recorderName: string; orgName: string | null; city: string; county: string;
  batchId: number | null; batchName: string | null; packageId: number | null; packageSeq: number | null; packageStatus: string | null;
  issues: Array<{ code: string; level: string; message: string }> | null;
}
interface Filters {
  batches: Array<{ id: number; name: string }>; orgs: Array<{ id: number; name: string }>;
  regions: Array<{ id: number; province: string; city: string; county: string }>; packages: Array<{ id: number; seq: number; status: string }>;
}

const route = useRoute();
const router = useRouter();
const KEYS = ['batchId', 'regionId', 'packageId', 'orgId', 'recorderId', 'status', 'forced', 'exported', 'from', 'to', 'q', 'sort', 'size', 'page'] as const;
type Key = (typeof KEYS)[number];
const f = reactive(Object.fromEntries(KEYS.map((k) => [k, ''])) as Record<Key, string>);
const kw = ref('');
const opts = ref<Filters>({ batches: [], orgs: [], regions: [], packages: [] });
const data = ref<{ items: Row[]; total: number; page: number; size: number; sums: { durationSec: number; voiceSec: number; forced: number } } | null>(null);
const loading = ref(false);
const error = ref('');
const playing = ref<string | null>(null);
const name = computed(() => (typeof route.query.name === 'string' ? route.query.name : ''));

function fromQuery() {
  for (const k of KEYS) f[k] = typeof route.query[k] === 'string' ? (route.query[k] as string) : '';
  if (!f.status) f.status = 'current';
  kw.value = f.q;
}
/** 改筛选条件：写回网址（除翻页外都回到第 1 页） */
function set(patch: Partial<Record<Key, string>>) {
  const next: Record<string, string> = Object.fromEntries(KEYS.map((k) => [k, f[k]]));
  // 先做级联清空（只在上级真的变了时清下级），再用 patch 覆盖：
  // 这样“第 N 包”链接同时带 batchId 和 packageId 时，packageId 不会被清掉
  if ('batchId' in patch && patch.batchId !== f.batchId) Object.assign(next, { regionId: '', packageId: '' });
  if ('regionId' in patch && patch.regionId !== f.regionId) next.packageId = '';
  Object.assign(next, patch);
  if (!('page' in patch)) next.page = '';
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(next)) if (v && !(k === 'status' && v === 'current')) query[k] = v;
  if (name.value && next.recorderId) query.name = name.value;
  void router.replace({ query });
}

async function loadOpts() {
  const q = new URLSearchParams();
  if (f.batchId) q.set('batchId', f.batchId);
  if (f.regionId) q.set('regionId', f.regionId);
  opts.value = await get<Filters>(`/api/recordings/filters?${q}`);
}
async function load() {
  loading.value = true;
  error.value = '';
  try {
    const q = new URLSearchParams();
    for (const k of KEYS) if (f[k]) q.set(k, f[k]);
    data.value = await get(`/api/recordings?${q}`);
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}
onMounted(async () => {
  fromQuery();
  await Promise.all([loadOpts(), load()]);
});
watch(() => route.query, async (nq, oq) => {
  fromQuery();
  if (nq.batchId !== oq?.batchId || nq.regionId !== oq?.regionId) await loadOpts();
  await load();
});

const active = computed(() => KEYS.some((k) => !['status', 'sort', 'size', 'page'].includes(k) && f[k]) || f.status !== 'current');
const reset = () => void router.replace({ query: {} });
const regionLabel = (g: { city: string; province: string; county: string }) => `${g.city || g.province} · ${g.county}`;
const STATUS_OPTIONS: Array<[string, string]> = [
  ['current', '状态：有效录音'], ['pending_review', '状态：录制中 + 待审核'], ['approved', '状态：已通过'], ['machine_failed', '状态：机检未过'],
  ['released', '状态：已释放'], ['rejected', '状态：已驳回'], ['superseded', '状态：被重录替换'], ['all', '状态：全部'],
];
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>语音明细</h1>
        <div class="sub">所有兼职录的每一条语音，可试听。“有效”= 机检通过或强制提交的最新一次录音；超时释放、被收回的录音标为“已释放”，仍可在这里查看。</div>
      </div>
    </div>

    <div class="panel">
      <div class="filters">
        <select class="input" :value="f.batchId" @change="set({ batchId: ($event.target as HTMLSelectElement).value })">
          <option value="">全部批次</option>
          <option v-for="b in opts.batches" :key="b.id" :value="String(b.id)">{{ b.name }}</option>
        </select>
        <select class="input" :value="f.regionId" @change="set({ regionId: ($event.target as HTMLSelectElement).value })">
          <option value="">全部区县</option>
          <option v-for="g in opts.regions" :key="g.id" :value="String(g.id)">{{ regionLabel(g) }}</option>
        </select>
        <select class="input" :value="f.packageId" :disabled="!opts.packages.length && !f.packageId" :title="opts.packages.length ? '' : '先选批次和区县'" @change="set({ packageId: ($event.target as HTMLSelectElement).value })">
          <option value="">全部任务包</option>
          <option v-if="f.packageId && !opts.packages.some((p) => String(p.id) === f.packageId)" :value="f.packageId">任务包 #{{ f.packageId }}</option>
          <option v-for="p in opts.packages" :key="p.id" :value="String(p.id)">第 {{ p.seq }} 包（{{ PACKAGE_STATUS[p.status]?.label }}）</option>
        </select>
        <select class="input" :value="f.orgId" @change="set({ orgId: ($event.target as HTMLSelectElement).value })">
          <option value="">全部组织</option>
          <option v-for="o in opts.orgs" :key="o.id" :value="String(o.id)">{{ o.name }}</option>
        </select>
        <select class="input" :value="f.status" title="有效录音＝录制中、待审核、已通过；已释放＝超时、被收回、兼职放弃；机检未过＝没通过机检也没强制提交" @change="set({ status: ($event.target as HTMLSelectElement).value })">
          <option v-for="[v, l] in STATUS_OPTIONS" :key="v" :value="v">{{ l }}</option>
        </select>
        <select class="input" :value="f.forced" @change="set({ forced: ($event.target as HTMLSelectElement).value })">
          <option value="">强制提交：不限</option><option value="1">只看强制提交</option><option value="0">排除强制提交</option>
        </select>
        <select class="input" :value="f.exported" @change="set({ exported: ($event.target as HTMLSelectElement).value })">
          <option value="">导出：不限</option><option value="0">未导出</option><option value="1">已导出</option>
        </select>
        <div class="dates">
          <input class="input" type="date" :value="f.from" title="录制日期从" @change="set({ from: ($event.target as HTMLInputElement).value })" />
          <span class="muted">至</span>
          <input class="input" type="date" :value="f.to" title="录制日期到" @change="set({ to: ($event.target as HTMLInputElement).value })" />
        </div>
        <form class="search" @submit.prevent="set({ q: kw.trim() })">
          <Icon name="search" />
          <input v-model="kw" class="input" placeholder="句子文本、兼职姓名或手机号，回车搜索" />
        </form>
      </div>
      <div class="summary">
        <div class="row">
          <span v-if="f.recorderId" class="chip">兼职：{{ name || `#${f.recorderId}` }} <button title="去掉" @click="set({ recorderId: '' })"><Icon name="x" :size="12" /></button></span>
          <template v-if="data">
            <span>共 <b>{{ data.total }}</b> 条</span>
            <span class="muted">录音 {{ fmtHours(data.sums.durationSec) }} · 有效 {{ fmtHours(data.sums.voiceSec) }}<template v-if="data.sums.forced"> · 强制提交 {{ data.sums.forced }} 条</template></span>
          </template>
          <span v-if="loading" class="muted small">加载中…</span>
        </div>
        <div class="row">
          <select class="input sm" :value="f.sort" @change="set({ sort: ($event.target as HTMLSelectElement).value })">
            <option value="">最新录的在前</option><option value="old">最早录的在前</option><option value="duration">时长最长在前</option>
          </select>
          <button v-if="active" class="btn sm" @click="reset">清空筛选</button>
        </div>
      </div>
      <p v-if="error" class="banner bad" style="margin: 12px 16px">{{ error }}</p>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>录制时间</th><th>批次 / 区县 / 任务包</th><th>方言文本</th><th>兼职</th><th>发音人</th><th>时长</th><th>状态</th><th>导出</th><th></th></tr></thead>
          <tbody>
            <template v-for="r in data?.items ?? []" :key="r.id">
              <tr>
                <td class="nowrap small">{{ fmtDateTime(r.createdAt) }}</td>
                <td class="nowrap">
                  <div class="small muted">{{ r.batchName ?? '—' }}</div>
                  {{ r.county }}<template v-if="r.packageSeq"> · <a class="link" @click="set({ batchId: String(r.batchId), packageId: String(r.packageId), status: 'all' })">第 {{ r.packageSeq }} 包</a></template>
                  <span class="muted small"> 第 {{ r.lineNo ?? r.seq }} 句</span>
                </td>
                <td class="text">{{ r.textDialect }}<div class="muted small">{{ r.textMandarin }}</div></td>
                <td class="nowrap"><a class="link" @click="router.replace({ query: { ...route.query, recorderId: String(r.recorderId), name: r.recorderName, page: undefined } })">{{ r.recorderName }}</a><div v-if="r.orgName" class="small muted">{{ r.orgName }}</div></td>
                <td class="nowrap small">{{ r.speakerCode }} · {{ GENDER_LABEL[r.gender] }} · {{ r.age }}</td>
                <td class="nowrap">{{ r.durationSec.toFixed(1) }}s<div class="small muted">有效 {{ r.voiceSec.toFixed(1) }}s</div></td>
                <td>
                  <div class="tags">
                    <span v-if="r.status === 'pending_review' && r.packageStatus === 'claimed'" class="tag blue">录制中</span>
                    <span v-else class="tag" :class="RECORDING_STATUS[r.status]?.tone">{{ RECORDING_STATUS[r.status]?.label ?? r.status }}</span>
                    <span v-if="r.forced" class="tag warn">强制提交</span>
                    <span v-if="r.noiseScene === '有噪音'" class="tag">有噪音</span>
                  </div>
                  <div v-for="i in (r.issues ?? []).filter((x) => x.level === 'block')" :key="i.code" class="bad small">{{ i.message }}</div>
                </td>
                <td class="small" :class="r.exportedAt ? 'ok' : 'muted'">{{ r.exportedAt ? '已导出' : '—' }}</td>
                <td><button class="btn sm" :class="{ primary: playing === r.id }" @click="playing = playing === r.id ? null : r.id"><Icon name="play" /></button></td>
              </tr>
              <tr v-if="playing === r.id" class="player"><td colspan="9"><audio :src="recordingAudioUrl(r.id)" controls autoplay /></td></tr>
            </template>
            <tr v-if="data && !data.items.length"><td colspan="9" class="empty">没有符合条件的录音</td></tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="data && data.total" :page="data.page" :size="data.size" :total="data.total" :sizes="[20, 50, 100]"
        @update:page="(p) => set({ page: String(p) })" @update:size="(s) => set({ size: String(s) })" />
    </div>
  </div>
</template>

<style scoped>
.filters { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.filters .input { margin: 0; height: 32px; padding: 0 8px; font-size: 13px; }
.dates { display: flex; align-items: center; gap: 4px; grid-column: span 2; }
.dates .input { flex: 1; min-width: 0; }
.search { position: relative; display: flex; align-items: center; grid-column: span 2; }
.search svg { position: absolute; left: 9px; color: var(--faint); }
.search .input { padding-left: 30px; }
.summary { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 16px; border-bottom: 1px solid var(--line); background: #fcfcfd; font-size: 13px; }
.summary .row { gap: 12px; }
.input.sm { height: 28px; padding: 0 6px; font-size: 12px; margin: 0; width: auto; }
.chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px 2px 10px; border-radius: 12px; background: var(--accent-weak); color: var(--accent); font-size: 12px; }
.chip button { border: 0; background: none; color: inherit; padding: 2px; display: inline-flex; }
.nowrap { white-space: nowrap; }
.text { min-width: 220px; }
.tags { display: flex; gap: 4px; flex-wrap: wrap; }
.link { color: var(--accent); cursor: pointer; }
.link:hover { text-decoration: underline; }
.player td { background: #f8faff; }
.player audio { width: 420px; max-width: 100%; }
</style>
