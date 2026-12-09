<script setup lang="ts">
/**
 * 数据大屏：按区县、兼职、组织、日期汇总人数和时长，方便填报数据、算进度。口径见 server/src/routes/stats.ts。
 * 表格里的时长统一用“小时”，方便直接抄进报表；也可以导出 Excel。
 */
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { get } from '../../lib/api';
import { toast } from '../../lib/toast';
import { durParts, fmtDateTime } from '../../lib/types';
import { errMsg } from '../../lib/admin/run';
import Icon from '../../components/Icon.vue';

interface County {
  id: number; province: string; city: string; county: string; area: string | null; registered: number; recorders: number; approved: number;
  approvedSec: number; voiceSec: number; reviewSec: number; activeSec: number; exportedSec: number; pushedSec: number; pushedVoiceSec: number;
  sentences: number; recorded: number; rejected: number; rejectedSec: number;
}
interface Worker {
  id: number; name: string; phone: string; active: boolean; orgName: string | null; homeProvince: string | null; homeCity: string | null; homeCounty: string | null;
  recordings: number; approved: number; approvedSec: number; voiceSec: number; reviewSec: number; activeSec: number; pushedSec: number;
  lastAt: string | null; rejected: number; rejectedSec: number;
}
interface Org { name: string; workers: number; recorders: number; approvedSec: number; voiceSec: number; reviewSec: number; activeSec: number; pushedSec: number; rejected: number; rejectedSec: number }
interface Day { day: string; recordings: number; sec: number; approvedSec: number; recorders: number; joined: number }
interface Overview {
  totals: { workers: number; recorders: number; activeWeek: number; counties: number; approved: number; approvedSec: number; voiceSec: number; reviewSec: number; activeSec: number;
    exportedSec: number; pushedSec: number; sentences: number; recorded: number; rejected: number; rejectedSec: number };
  counties: County[]; workers: Worker[]; orgs: Org[]; days: Day[]; generatedAt: string;
}

const filter = reactive({ batchId: '', phase: '' });
const batches = ref<Array<{ id: number; name: string; phase: string }>>([]);
const data = ref<Overview | null>(null);
const loading = ref(false);
const query = () => new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
let seq = 0;
async function load() {
  const my = ++seq;
  loading.value = true;
  try {
    const d = await get<Overview>(`/api/stats/overview?${query()}`);
    if (my === seq) data.value = d;
  } catch (err) {
    if (my === seq) toast(`数据加载失败：${errMsg(err)}`, 'bad');
  } finally {
    if (my === seq) loading.value = false;
  }
}
onMounted(async () => {
  void load();
  batches.value = await get<typeof batches.value>('/api/stats/batches').catch(() => []);
});
watch(filter, () => void load());
// 每 2 分钟自动刷新（页面在前台时）
const timer = window.setInterval(() => {
  if (document.visibilityState === 'visible') void load();
}, 120_000);
onUnmounted(() => window.clearInterval(timer));
const xlsxUrl = computed(() => `/api/stats/overview.xlsx?${query()}`);

/** 小时，两位小数 */
const hh = (s: number) => (s / 3600).toFixed(2);
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : '—');
/** 甲方要求：每个区县首次推送满 10 小时，之后每次满 30 小时 */
const FIRST_PUSH_H = 10;

// ---------- 区县 ----------
type CountyKey = 'approvedSec' | 'voiceSec' | 'recorders' | 'registered' | 'progress' | 'pushedSec' | 'reviewSec' | 'name';
const cSort = ref<CountyKey>('approvedSec');
const cq = ref('');
const counties = computed(() => {
  const k = cSort.value;
  const val = (c: County) => (k === 'progress' ? (c.sentences ? c.recorded / c.sentences : 0) : k === 'name' ? 0 : c[k]);
  const list = (data.value?.counties ?? []).filter((c) => !cq.value.trim() || `${c.province}${c.city}${c.county}${c.area ?? ''}`.includes(cq.value.trim()));
  return k === 'name' ? list : [...list].sort((a, b) => val(b) - val(a));
});
const cMax = computed(() => Math.max(1, ...(data.value?.counties ?? []).map((c) => c.approvedSec + c.reviewSec + c.activeSec)));

// ---------- 兼职 ----------
type WorkerKey = 'approvedSec' | 'voiceSec' | 'reviewSec' | 'recordings' | 'lastAt' | 'rejected';
const wSort = ref<WorkerKey>('approvedSec');
const wq = ref('');
const wAll = ref(false);
const workersShown = computed(() => {
  const k = wSort.value;
  const q = wq.value.trim();
  const list = (data.value?.workers ?? []).filter((w) => !q || `${w.name}${w.phone}${w.orgName ?? ''}${w.homeProvince ?? ''}${w.homeCity ?? ''}${w.homeCounty ?? ''}`.includes(q));
  const v = (w: Worker) => (k === 'lastAt' ? (w.lastAt ? new Date(w.lastAt).getTime() : 0) : w[k]);
  return [...list].sort((a, b) => v(b) - v(a));
});
const wMax = computed(() => Math.max(1, ...(data.value?.workers ?? []).map((w) => w.approvedSec + w.reviewSec + w.activeSec)));

// ---------- 每日 ----------
const dMax = computed(() => Math.max(1, ...(data.value?.days ?? []).map((d) => d.sec)));
const hoverDay = ref<Day | null>(null);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>数据大屏</h1>
        <div class="sub">实际时长 = 审核通过的录音的音频文件时长（与兼职列表、结算表一致）；表格里时长单位都是小时。<template v-if="data">更新于 {{ fmtDateTime(data.generatedAt) }}，每 2 分钟自动刷新。</template></div>
      </div>
      <div class="row">
        <select v-model="filter.batchId" class="input" style="width: auto; margin: 0">
          <option value="">全部批次</option>
          <option v-for="b in batches" :key="b.id" :value="String(b.id)">{{ b.name }}（{{ b.phase }}）</option>
        </select>
        <select v-model="filter.phase" class="input" style="width: auto; margin: 0">
          <option value="">全部阶段</option>
          <option value="试录">试录</option>
          <option value="正式">正式</option>
        </select>
        <button class="btn" :disabled="loading" @click="load"><Icon name="refresh" /> 刷新</button>
        <a class="btn primary" :href="xlsxUrl"><Icon name="download" /> 导出 Excel</a>
      </div>
    </div>

    <p v-if="!data" class="muted">{{ loading ? '加载中…' : '' }}</p>
    <template v-if="data">
      <div class="stat-row">
        <div class="stat"><div class="label">兼职（在用账号）</div><div class="value">{{ data.totals.workers }}<small>人 · 录过音 {{ data.totals.recorders }} · 近 7 天 {{ data.totals.activeWeek }}</small></div></div>
        <div class="stat"><div class="label">有录音的区县</div><div class="value">{{ data.totals.counties }}<small>个</small></div></div>
        <div class="stat"><div class="label">实际时长（已通过）</div><div class="value ok">{{ durParts(data.totals.approvedSec)[0] }}<small>{{ durParts(data.totals.approvedSec)[1] }} · {{ data.totals.approved }} 条</small></div></div>
        <div class="stat"><div class="label">其中有效发声</div><div class="value">{{ durParts(data.totals.voiceSec)[0] }}<small>{{ durParts(data.totals.voiceSec)[1] }}</small></div></div>
        <div class="stat"><div class="label">待审核 / 录制中</div><div class="value">{{ hh(data.totals.reviewSec) }}<small>/ {{ hh(data.totals.activeSec) }} 小时</small></div></div>
        <div class="stat"><div class="label">已推甲方</div><div class="value">{{ durParts(data.totals.pushedSec)[0] }}<small>{{ durParts(data.totals.pushedSec)[1] }} · 已交付 {{ hh(data.totals.exportedSec) }} 小时</small></div></div>
        <div class="stat"><div class="label">句子进度</div><div class="value">{{ pct(data.totals.recorded, data.totals.sentences) }}<small>{{ data.totals.recorded }} / {{ data.totals.sentences }}</small></div></div>
        <div class="stat"><div class="label">甲方退回</div><div class="value" :class="{ bad: data.totals.rejected }">{{ data.totals.rejected }}<small>句 · {{ hh(data.totals.rejectedSec) }} 小时</small></div></div>
      </div>

      <div class="panel">
        <div class="panel-head"><b>近 30 天每天录音时长</b><span class="small muted">按录音时间（北京时间），只算现在有效的录音（待审核 + 已通过）；深色 = 其中已审核通过</span></div>
        <div class="days">
          <div v-for="d in data.days" :key="d.day" class="day" @mouseenter="hoverDay = d" @mouseleave="hoverDay = null">
            <div class="bar" :style="{ height: `${(d.sec / dMax) * 100}%` }"><div class="bar-ok" :style="{ height: d.sec ? `${(d.approvedSec / d.sec) * 100}%` : '0' }" /></div>
            <div class="day-label">{{ d.day.slice(8) === '01' || d === data.days[0] || d === data.days[data.days.length - 1] || Number(d.day.slice(8)) % 5 === 0 ? d.day.slice(5) : '' }}</div>
          </div>
        </div>
        <div class="day-tip small">
          <template v-if="hoverDay">{{ hoverDay.day }}：录音 {{ hoverDay.recordings }} 条、{{ hh(hoverDay.sec) }} 小时（已通过 {{ hh(hoverDay.approvedSec) }}），{{ hoverDay.recorders }} 人录音，新注册 {{ hoverDay.joined }} 人</template>
          <template v-else>鼠标移到柱子上看当天明细</template>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><b>区县（{{ counties.length }}）</b><span class="small muted">注册 = 家乡在这个区县的在用兼职；参与 = 在这个区县录过音的人；首次推送要满 {{ FIRST_PUSH_H }} 小时、之后每次满 30 小时</span></div>
        <div class="toolbar">
          <input v-model="cq" class="input" placeholder="搜索省、市、区县、片区" style="width: 220px" />
          <span class="small muted">排序</span>
          <select v-model="cSort" class="input">
            <option value="approvedSec">实际时长</option>
            <option value="voiceSec">有效发声</option>
            <option value="pushedSec">已推甲方</option>
            <option value="reviewSec">待审核</option>
            <option value="progress">句子进度</option>
            <option value="recorders">参与人数</option>
            <option value="registered">注册人数</option>
            <option value="name">地区</option>
          </select>
        </div>
        <div class="scroll">
          <table class="grid">
            <thead>
              <tr>
                <th>地区</th><th>片区</th><th>注册</th><th>参与</th><th>句子进度</th><th style="min-width: 220px">实际时长 · 待审核 · 录制中</th>
                <th>有效发声</th><th>已交付</th><th>已推甲方</th><th>甲方退回</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in counties" :key="c.id">
                <td>{{ c.city || c.province }} · <b>{{ c.county }}</b></td>
                <td class="small">{{ c.area || '—' }}</td>
                <td>{{ c.registered }}</td>
                <td>{{ c.recorders }}</td>
                <td>
                  <div class="meter" :title="`${c.recorded} / ${c.sentences} 句`"><div :style="{ width: c.sentences ? `${(c.recorded / c.sentences) * 100}%` : '0' }" /></div>
                  <span class="small">{{ pct(c.recorded, c.sentences) }} <span class="muted">{{ c.recorded }}/{{ c.sentences }}</span></span>
                </td>
                <td>
                  <div class="stack" :title="`实际 ${hh(c.approvedSec)} · 待审核 ${hh(c.reviewSec)} · 录制中 ${hh(c.activeSec)} 小时`">
                    <div class="s-ok" :style="{ width: `${(c.approvedSec / cMax) * 100}%` }" />
                    <div class="s-review" :style="{ width: `${(c.reviewSec / cMax) * 100}%` }" />
                    <div class="s-active" :style="{ width: `${(c.activeSec / cMax) * 100}%` }" />
                  </div>
                  <span class="small"><b>{{ hh(c.approvedSec) }}</b> · {{ hh(c.reviewSec) }} · {{ hh(c.activeSec) }}</span>
                </td>
                <td>{{ hh(c.voiceSec) }}</td>
                <td>{{ hh(c.exportedSec) }}</td>
                <td>
                  {{ hh(c.pushedSec) }}
                  <span v-if="!c.pushedSec && c.approvedSec" class="tag" :class="c.approvedSec >= FIRST_PUSH_H * 3600 ? 'ok' : ''" :title="`首次推送要满 ${FIRST_PUSH_H} 小时（按实际时长）`">{{ c.approvedSec >= FIRST_PUSH_H * 3600 ? '可首推' : `首推差 ${hh(FIRST_PUSH_H * 3600 - c.approvedSec)}` }}</span>
                </td>
                <td><span v-if="c.rejected" class="bad">{{ c.rejected }} 句 · {{ hh(c.rejectedSec) }}</span><span v-else class="muted">—</span></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="legend small muted"><span><i class="s-ok" />实际时长（已通过）</span><span><i class="s-review" />待审核</span><span><i class="s-active" />录制中</span></div>
      </div>

      <div class="panel">
        <div class="panel-head"><b>兼职（{{ workersShown.length }}）</b><span class="small muted">单人录制时长；甲方退回的录音已作废，不在时长里</span></div>
        <div class="toolbar">
          <input v-model="wq" class="input" placeholder="姓名、手机号、组织、家乡" style="width: 220px" />
          <span class="small muted">排序</span>
          <select v-model="wSort" class="input">
            <option value="approvedSec">实际时长</option>
            <option value="voiceSec">有效发声</option>
            <option value="reviewSec">待审核</option>
            <option value="recordings">录音条数</option>
            <option value="lastAt">最近录音</option>
            <option value="rejected">甲方退回</option>
          </select>
        </div>
        <div class="scroll">
          <table class="grid">
            <thead><tr><th>#</th><th>姓名</th><th>组织</th><th>家乡</th><th style="min-width: 220px">实际时长 · 待审核 · 录制中</th><th>有效发声</th><th>已推甲方</th><th>录音条数</th><th>甲方退回</th><th>最近录音</th></tr></thead>
            <tbody>
              <tr v-for="(w, i) in (wAll ? workersShown : workersShown.slice(0, 50))" :key="w.id" :class="{ muted: !w.active }">
                <td class="small muted">{{ i + 1 }}</td>
                <td>{{ w.name }}<span v-if="!w.active" class="small muted">（停用）</span></td>
                <td class="small">{{ w.orgName ?? '未分组' }}</td>
                <td class="small">{{ w.homeCity || w.homeProvince }} {{ w.homeCounty }}</td>
                <td>
                  <div class="stack">
                    <div class="s-ok" :style="{ width: `${(w.approvedSec / wMax) * 100}%` }" />
                    <div class="s-review" :style="{ width: `${(w.reviewSec / wMax) * 100}%` }" />
                    <div class="s-active" :style="{ width: `${(w.activeSec / wMax) * 100}%` }" />
                  </div>
                  <span class="small"><b>{{ hh(w.approvedSec) }}</b> · {{ hh(w.reviewSec) }} · {{ hh(w.activeSec) }}</span>
                </td>
                <td>{{ hh(w.voiceSec) }}</td>
                <td>{{ hh(w.pushedSec) }}</td>
                <td>{{ w.recordings }}</td>
                <td><span v-if="w.rejected" class="bad">{{ w.rejected }} 句 · {{ hh(w.rejectedSec) }}</span><span v-else class="muted">—</span></td>
                <td class="small">{{ w.lastAt ? fmtDateTime(w.lastAt) : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="workersShown.length > 50" class="toolbar" style="border: 0"><button class="btn sm" @click="wAll = !wAll">{{ wAll ? '只看前 50 名' : `显示全部 ${workersShown.length} 人` }}</button></div>
      </div>

      <div class="panel">
        <div class="panel-head"><b>组织</b></div>
        <table class="grid">
          <thead><tr><th>组织</th><th>兼职人数</th><th>录过音</th><th>实际时长</th><th>有效发声</th><th>待审核</th><th>录制中</th><th>已推甲方</th><th>甲方退回</th></tr></thead>
          <tbody>
            <tr v-for="o in data.orgs" :key="o.name">
              <td>{{ o.name }}</td><td>{{ o.workers }}</td><td>{{ o.recorders }}</td><td><b>{{ hh(o.approvedSec) }}</b></td><td>{{ hh(o.voiceSec) }}</td>
              <td>{{ hh(o.reviewSec) }}</td><td>{{ hh(o.activeSec) }}</td><td>{{ hh(o.pushedSec) }}</td>
              <td><span v-if="o.rejected" class="bad">{{ o.rejected }} 句 · {{ hh(o.rejectedSec) }}</span><span v-else class="muted">—</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style scoped>
.scroll { max-height: 560px; overflow: auto; }
.scroll thead th { position: sticky; top: 0; z-index: 1; }
.days { display: flex; align-items: stretch; gap: 2px; height: 160px; padding: 16px 16px 0; }
.day { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; cursor: default; min-width: 0; }
.day .bar { background: #bfdbfe; border-radius: 4px 4px 0 0; display: flex; flex-direction: column; justify-content: flex-end; min-height: 0; overflow: hidden; }
.day .bar-ok { background: var(--accent); }
.day:hover .bar { outline: 2px solid #93c5fd; }
.day-label { height: 18px; font-size: 11px; color: var(--muted); text-align: center; white-space: nowrap; overflow: visible; }
.day-tip { padding: 6px 16px 12px; color: var(--muted); min-height: 20px; }
.meter { height: 6px; background: #f1f5f9; border-radius: 3px; overflow: hidden; width: 120px; margin-bottom: 2px; }
.meter > div { height: 100%; background: var(--accent); border-radius: 3px; }
.stack { display: flex; gap: 2px; height: 8px; margin-bottom: 2px; }
.stack > div { height: 100%; border-radius: 2px; }
.s-ok { background: var(--accent); }
.s-review { background: #93c5fd; }
.s-active { background: #dbeafe; }
.legend { display: flex; gap: 16px; padding: 8px 16px 12px; }
.legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
tr.muted td { color: var(--muted); }
</style>
