<script setup lang="ts">
/**
 * 数据大屏：站在平台管理者的角度看进度、人力、质量、审核效率和交付。口径见 server/src/routes/stats.ts。
 * 六个视角：总览 / 地区（片区 → 市 → 区县逐级下钻）/ 兼职 / 组织 / 审核 / 交付；
 * 点区县、兼职打开详情（任务包、参与的人 / 区县、每日趋势），详情里还能继续点。
 * 表格里时长统一用“小时”（两位小数），鼠标放上去看精确值，方便直接抄进报表；也可以导出 Excel。
 */
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { get } from '../../lib/api';
import { toast } from '../../lib/toast';
import { fmtDateTime, fmtHours, PACKAGE_STATUS, pkgName, UNPUBLISHED } from '../../lib/types';
import { errMsg } from '../../lib/admin/run';
import { AGE_GROUPS, ageGroupOf, demoCheck, emptyDemo, GENDER_MAX, sumDemo, type Demo } from '@shiyin/shared';
import { auth } from '../../lib/auth';
import Icon from '../../components/Icon.vue';
import TrendBars from '../../components/TrendBars.vue';

type Row = Record<string, any>;
interface Overview {
  filter: Row; totals: Row; counties: Row[]; workers: Row[]; orgs: Row[]; reviewers: Row[]; reviewerDays: Array<{ day: string; uid: number; approved: number; approvedSentences: number; approvedSec: number; returned: number; returnedSentences: number }>; backlog: Row[]; exports: Row[]; days: Row[];
  cross: Array<{ uid: number; gid: number; recordings: number; approvedSec: number; voiceSec: number; reviewSec: number; activeSec: number; rejected: number; lastAt: string | null }>;
  generatedAt: string;
}

const route = useRoute();
const router = useRouter();
const DAY = 86400_000;
const bjDay = (t: number) => new Date(t + 8 * 3600_000).toISOString().slice(0, 10);

// ---------- 筛选（写进地址栏，刷新 / 分享链接都保留） ----------
const q0 = route.query as Record<string, string | undefined>;
const filter = reactive({ batchId: q0.batchId ?? '', phase: q0.phase ?? '', orgId: q0.orgId ?? '', from: q0.from ?? bjDay(Date.now() - 29 * DAY), to: q0.to ?? bjDay(Date.now()) });
type Tab = 'overview' | 'region' | 'worker' | 'org' | 'review' | 'delivery';
const TABS: Array<[Tab, string]> = [['overview', '总览'], ['region', '地区'], ['worker', '兼职'], ['org', '组织'], ['review', '审核'], ['delivery', '交付']];
const tab = ref<Tab>((TABS.some(([k]) => k === q0.tab) ? q0.tab : 'overview') as Tab);
const quick = (n: number) => {
  filter.to = bjDay(Date.now());
  filter.from = bjDay(Date.now() - (n - 1) * DAY);
};
const quickOn = (n: number) => filter.to === bjDay(Date.now()) && filter.from === bjDay(Date.now() - (n - 1) * DAY);
const options = ref<{ batches: Array<{ id: number; name: string; phase: string }>; orgs: Array<{ id: number; name: string }> }>({ batches: [], orgs: [] });
const query = () => new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();

const data = ref<Overview | null>(null);
const loading = ref(false);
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
  options.value = await get<typeof options.value>('/api/stats/options').catch(() => ({ batches: [], orgs: [] }));
});
watch(filter, () => {
  void load();
  void router.replace({ query: { ...Object.fromEntries(Object.entries(filter).filter(([, v]) => v)), tab: tab.value } });
});
watch(tab, () => void router.replace({ query: { ...route.query, tab: tab.value } }));
// 每 2 分钟自动刷新（页面在前台、没开详情时）
const timer = window.setInterval(() => {
  if (document.visibilityState === 'visible' && !drawer.value) void load();
}, 120_000);
onUnmounted(() => window.clearInterval(timer));
const xlsxUrl = computed(() => `/api/stats/overview.xlsx?${query()}`);

// ---------- 格式 ----------
/** 小时，两位小数 */
const hh = (s: number) => (Number(s) / 3600).toFixed(2);
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : '—');
const ago = (t: string | null) => {
  if (!t) return '—';
  const h = (Date.now() - new Date(t).getTime()) / 3600_000;
  return h < 1 ? `${Math.max(1, Math.round(h * 60))} 分钟` : h < 48 ? `${h.toFixed(1)} 小时` : `${Math.round(h / 24)} 天`;
};
const dur = (sec: number | null) => (sec == null ? '—' : sec < 3600 ? `${Math.max(1, Math.round(sec / 60))} 分钟` : `${(sec / 3600).toFixed(1)} 小时`);
const place = (r: Row) => `${r.city || r.province} · ${r.county}`;
/** 发音人结构（甲方要求见 @shiyin/shared demographics）：区县行上的 demo = { sec: 有效录音时长, people: 人数 } */
const demoSec = (r: Row | null | undefined): Demo => r?.demo?.sec ?? emptyDemo();
const genderText = (g: string | null | undefined) => (g === 'male' ? '男' : g === 'female' ? '女' : '—');
const ageText = (age: number | null | undefined) => {
  const g = AGE_GROUPS.find((x) => x.key === ageGroupOf(age));
  return age == null ? '—' : `${age} 岁${g ? `（${g.label}）` : ''}`;
};
const share = (v: number) => `${Math.round(v * 100)}%`;
function demoTitle(r: Row) {
  const k = demoCheck(demoSec(r));
  const ppl = r.demo?.people as Demo | undefined;
  return [
    '按有效录音时长（录制中 + 待审核 + 已通过）；甲方要求：老年 40%、中年 30%、青年 30%，各上下浮动 20%；单一性别不超过 70%',
    ...k.ages.map((a) => `${a.name}：${hh(a.value)} 小时 · ${share(a.share)}${ppl ? ` · ${ppl[a.key]} 人` : ''}（要求 ${share(a.lo)}～${share(a.hi)}）${a.ok ? '' : ' ✗'}`),
    `男：${hh(k.gender.male)} 小时 · ${share(k.gender.maleShare)}　女：${hh(k.gender.female)} 小时 · ${share(k.gender.femaleShare)}${k.gender.ok ? '' : ' ✗'}`,
    ...(demoSec(r).ageUnknown || demoSec(r).genderUnknown ? [`没填年龄 ${hh(demoSec(r).ageUnknown)} 小时、没填性别 ${hh(demoSec(r).genderUnknown)} 小时（不计入占比）`] : []),
  ].join('\n');
}
/** 甲方要求：每个区县首次推送满 10 小时，之后每次满 30 小时（口径待甲方确认，先按实际时长） */
const FIRST_PUSH_SEC = 10 * 3600;
const NEXT_PUSH_SEC = 30 * 3600;

const T = computed(() => data.value?.totals ?? {});

// ---------- 总览：趋势指标切换 ----------
type Metric = 'recordedSec' | 'approvedSec' | 'recorders' | 'joined' | 'pkgSubmitted' | 'pkgApproved' | 'rejected';
const METRICS: Array<[Metric, string, boolean]> = [
  ['recordedSec', '录音时长', true], ['approvedSec', '审核通过时长', true], ['recorders', '录音人数', false], ['joined', '新注册兼职', false],
  ['pkgSubmitted', '提交的包', false], ['pkgApproved', '通过的包', false], ['rejected', '甲方退回句', false],
];
const metric = ref<Metric>('recordedSec');
const metricIsSec = computed(() => METRICS.find(([k]) => k === metric.value)?.[2] ?? false);
const trend = computed(() => (data.value?.days ?? []).map((d) => ({ day: d.day as string, value: Number(d[metric.value]) || 0 })));
const trendFmt = (v: number) => (metricIsSec.value ? `${hh(v)} 小时` : `${Math.round(v)}`);

/** 时长管道：录制中 → 待审核 → 已通过未交付 → 已交付未推 → 已推甲方 */
const pipeline = computed(() => {
  const t = T.value;
  const delivered = Math.max(0, (t.exportedSec ?? 0) - (t.pushedSec ?? 0));
  const approvedNotDelivered = Math.max(0, (t.approvedSec ?? 0) - (t.exportedSec ?? 0));
  const parts = [
    { key: 'active', label: '录制中', sec: t.activeSec ?? 0, cls: 'p1' },
    { key: 'review', label: '待审核', sec: t.reviewSec ?? 0, cls: 'p2' },
    { key: 'approved', label: '已通过未交付', sec: approvedNotDelivered, cls: 'p3' },
    { key: 'exported', label: '已交付未推甲方', sec: delivered, cls: 'p4' },
    { key: 'pushed', label: '已推甲方', sec: t.pushedSec ?? 0, cls: 'p5' },
  ];
  const all = parts.reduce((s, p) => s + p.sec, 0) || 1;
  return parts.map((p) => ({ ...p, w: (p.sec / all) * 100 }));
});
const pkgDist = computed(() => {
  const t = T.value;
  const parts = [
    { label: '未发布', n: t.pkgUnpublished ?? 0, cls: 'q0' },
    { label: '待领取', n: t.pkgOpen ?? 0, cls: 'q1' },
    { label: '录制中', n: t.pkgClaimed ?? 0, cls: 'q2' },
    { label: '待审核', n: t.pkgSubmitted ?? 0, cls: 'q3' },
    { label: '已通过', n: t.pkgApproved ?? 0, cls: 'q4' },
  ];
  const all = parts.reduce((s, p) => s + p.n, 0) || 1;
  return parts.map((p) => ({ ...p, w: (p.n / all) * 100 }));
});

/** 需要关注：点一下跳到对应视角 */
const alerts = computed(() => {
  const d = data.value;
  if (!d) return [];
  const out: Array<{ tone: 'bad' | 'warn'; text: string; go: () => void }> = [];
  const old = d.backlog.filter((b) => Date.now() - new Date(b.submittedAt).getTime() > 24 * 3600_000);
  if (old.length) out.push({ tone: 'bad', text: `${old.length} 个包提交超过 24 小时还没审（最久 ${ago(d.backlog[0].submittedAt)}）`, go: () => (tab.value = 'review') });
  if (T.value.pkgOverdue) out.push({ tone: 'warn', text: `${T.value.pkgOverdue} 个包已过截止时间还没提交（下次有人访问时会自动释放）`, go: () => { tab.value = 'region'; regionSort.value = 'pkgOverdue'; } });
  const ready = d.counties.filter((c) => !c.pushedSec && c.approvedSec - c.exportedSec >= FIRST_PUSH_SEC);
  if (ready.length) out.push({ tone: 'warn', text: `${ready.length} 个区县已通过满 10 小时还没推给甲方：${ready.slice(0, 3).map((c) => c.county).join('、')}${ready.length > 3 ? ' 等' : ''}`, go: () => (tab.value = 'delivery') });
  const stale = d.counties.filter((c) => c.pkgOpen > 0 && (!c.lastAt || Date.now() - new Date(c.lastAt).getTime() > 7 * DAY));
  if (stale.length) out.push({ tone: 'warn', text: `${stale.length} 个区县有待领取的包，但近 7 天没人录：${stale.slice(0, 3).map((c) => c.county).join('、')}${stale.length > 3 ? ' 等' : ''}`, go: () => { tab.value = 'region'; regionSort.value = 'lastAt'; } });
  const demoBad = (data.value?.counties ?? []).filter((c) => (Number(c.validSec) || 0) >= 3600 && !demoCheck(demoSec(c)).ok);
  if (demoBad.length) out.push({ tone: 'warn', text: `${demoBad.length} 个区县的发音人年龄段或性别比例超出甲方要求：${demoBad.slice(0, 3).map((c) => c.county).join('、')}${demoBad.length > 3 ? ' 等' : ''}`, go: () => { tab.value = 'region'; setLevel('county'); regionSort.value = 'demoOff'; } });
  if (T.value.pkgUnpublished) out.push({ tone: 'warn', text: `${T.value.pkgUnpublished} 个任务包还没发布，兼职看不到`, go: () => { tab.value = 'region'; regionSort.value = 'pkgUnpublished'; } });
  const badW = d.workers.filter((w) => w.recordings >= 20 && w.reviewRejected / (w.recordings + w.reviewRejected) > 0.2);
  if (badW.length) out.push({ tone: 'warn', text: `${badW.length} 名兼职审核退回率超过 20%：${badW.slice(0, 3).map((w) => w.name).join('、')}${badW.length > 3 ? ' 等' : ''}`, go: () => { tab.value = 'worker'; workerSort.value = 'reviewRejected'; } });
  if (T.value.neverRecorded) out.push({ tone: 'warn', text: `${T.value.neverRecorded} 名兼职注册后还没录过音`, go: () => { tab.value = 'worker'; workerSort.value = 'createdAt'; workerOnlyIdle.value = true; } });
  return out;
});

// ---------- 地区：片区 → 市 → 区县 ----------
type Level = 'area' | 'city' | 'county';
const level = ref<Level>('county');
const scope = ref<{ area?: string; city?: string }>({});
const regionQ = ref('');
const regionSort = ref('approvedSec');
const regionOnlyActive = ref(true);
const SUM_KEYS = ['registered', 'recorders', 'sentences', 'recorded', 'approved', 'approvedSec', 'voiceSec', 'reviewSec', 'activeSec', 'exportedSec', 'pushedSec', 'pushedVoiceSec',
  'pkgOpen', 'pkgUnpublished', 'pkgClaimed', 'pkgSubmitted', 'pkgApproved', 'pkgReturned', 'pkgOverdue', 'reviewRejected', 'forced', 'rejected', 'rejectedSec', 'periodRecordedSec', 'periodApprovedSec'];
function sumRows(rows: Row[], base: Row = {}): Row {
  const o: Row = { ...base, lastAt: null, n: rows.length };
  for (const k of SUM_KEYS) o[k] = rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  o.demo = { sec: sumDemo(rows.map((r) => r.demo?.sec)), people: sumDemo(rows.map((r) => r.demo?.people)) };
  for (const r of rows) if (r.lastAt && (!o.lastAt || r.lastAt > o.lastAt)) o.lastAt = r.lastAt;
  return o;
}
const scopedCounties = computed(() => (data.value?.counties ?? []).filter((c) =>
  (!scope.value.area || (c.area || '未配置片区') === scope.value.area) && (!scope.value.city || (c.city || c.province) === scope.value.city)));
const regionRows = computed(() => {
  let list: Row[];
  if (level.value === 'county') list = scopedCounties.value.map((c) => ({ ...c, key: `c${c.id}`, label: place(c) }));
  else {
    const m = new Map<string, Row[]>();
    for (const c of scopedCounties.value) {
      const k = level.value === 'area' ? c.area || '未配置片区' : c.city || c.province;
      m.set(k, [...(m.get(k) ?? []), c]);
    }
    list = [...m.entries()].map(([k, rows]) => sumRows(rows, { key: `${level.value}:${k}`, label: k, group: k, counties: rows.length }));
  }
  const q = regionQ.value.trim();
  if (q) list = list.filter((r) => `${r.label}${r.area ?? ''}${r.province ?? ''}`.includes(q));
  if (regionOnlyActive.value) list = list.filter((r) => r.sentences || r.recordings || r.approvedSec || r.registered);
  const k = regionSort.value;
  const v = (r: Row) => (k === 'demoOff' ? demoCheck(demoSec(r)).off : k === 'progress' ? (r.sentences ? r.recorded / r.sentences : 0) : k === 'lastAt' ? -(r.lastAt ? new Date(r.lastAt).getTime() : 0) : Number(r[k]) || 0);
  return k === 'label' ? list : [...list].sort((x, y) => v(y) - v(x));
});
const regionTotal = computed(() => sumRows(regionRows.value));
const regionMax = computed(() => Math.max(1, ...regionRows.value.map((r) => r.approvedSec + r.reviewSec + r.activeSec)));
function drillRegion(r: Row) {
  if (level.value === 'county') return openCounty(r.id);
  scope.value = level.value === 'area' ? { area: r.group } : { ...scope.value, city: r.group };
  level.value = level.value === 'area' ? 'city' : 'county';
}
function setLevel(l: Level) {
  level.value = l;
  scope.value = {};
}

// ---------- 兼职 ----------
const workerQ = ref('');
const workerSort = ref('approvedSec');
const workerOnlyIdle = ref(false);
const workerAll = ref(false);
const countyName = computed(() => new Map((data.value?.counties ?? []).map((c) => [Number(c.id), c.county as string])));
const workerRows = computed(() => {
  const q = workerQ.value.trim();
  let list = (data.value?.workers ?? []).filter((w) => !q || `${w.name}${w.phone}${w.orgName ?? ''}${w.homeProvince ?? ''}${w.homeCity ?? ''}${w.homeCounty ?? ''}`.includes(q));
  if (workerOnlyIdle.value) list = list.filter((w) => w.active && !w.recordings);
  const k = workerSort.value;
  const t = (x: string | null) => (x ? new Date(x).getTime() : 0);
  const v = (w: Row) => (k === 'lastAt' || k === 'createdAt' ? t(w[k]) : k === 'rejectRate' ? (w.recordings ? w.reviewRejected / (w.recordings + w.reviewRejected) : 0) : Number(w[k]) || 0);
  return [...list].sort((x, y) => v(y) - v(x));
});
const workerTotal = computed(() => {
  const o = sumRows(workerRows.value);
  for (const k of ['recordings', 'machineFailed', 'pkgApproved']) o[k] = workerRows.value.reduce((s, w) => s + (Number(w[k]) || 0), 0);
  return o;
});
const workerMax = computed(() => Math.max(1, ...workerRows.value.map((w) => w.approvedSec + w.reviewSec + w.activeSec)));
function showOrg(o: Row) {
  filter.orgId = String(o.id);
  tab.value = 'worker';
}

// ---------- 交付 ----------
const delivery = computed(() => (data.value?.counties ?? []).filter((c) => c.approvedSec || c.exportedSec || c.pushedSec).map((c): Row => {
  const need = c.pushedSec > 0 ? NEXT_PUSH_SEC : FIRST_PUSH_SEC;
  const pending = Math.max(0, c.approvedSec - c.exportedSec);
  return { ...c, need, pending, ok: pending >= need, first: !c.pushedSec };
}).sort((a, b) => Number(b.ok) - Number(a.ok) || b.pending - a.pending));

// ---------- 下钻详情：区县 / 兼职（抽屉，可以互相跳） ----------
type Drawer = { kind: 'county'; id: number } | { kind: 'worker'; id: number } | { kind: 'reviewer'; id: number };
const drawer = ref<Drawer | null>(null);
const history = ref<Drawer[]>([]);
const detail = ref<Row | null>(null);
const detailTab = ref('packages');
function open(d: Drawer) {
  if (drawer.value) history.value.push(drawer.value);
  drawer.value = d;
}
const openCounty = (id: number) => open({ kind: 'county', id });
const openWorker = (id: number) => open({ kind: 'worker', id });
const openReviewer = (id: number) => open({ kind: 'reviewer', id });
function back() {
  drawer.value = history.value.pop() ?? null;
}
function closeDrawer() {
  drawer.value = null;
  history.value = [];
}
watch(drawer, async (d) => {
  detail.value = null;
  if (!d) return;
  detailTab.value = 'packages';
  try {
    detail.value = await get<Row>(`/api/stats/${d.kind}/${d.id}?${query()}`);
  } catch (err) {
    toast(errMsg(err), 'bad');
  }
});
const drawerCounty = computed(() => (drawer.value?.kind === 'county' ? data.value?.counties.find((c) => Number(c.id) === drawer.value!.id) ?? null : null));
const drawerReviewer = computed(() => (drawer.value?.kind === 'reviewer' ? data.value?.reviewers.find((r) => Number(r.id) === drawer.value!.id) ?? null : null));
/** 每天每个审核员：行 = 有审核操作的日期（新的在上），列 = 审核员 */
const revMatrix = computed(() => {
  const d = data.value;
  if (!d) return { cols: [] as Row[], rows: [] as Array<{ day: string; cells: Map<number, Row>; approved: number; approvedSec: number; returned: number }> };
  const days = new Map<string, { day: string; cells: Map<number, Row>; approved: number; approvedSec: number; returned: number }>();
  for (const x of d.reviewerDays ?? []) {
    const r = days.get(x.day) ?? { day: x.day, cells: new Map(), approved: 0, approvedSec: 0, returned: 0 };
    r.cells.set(x.uid, x);
    r.approved += x.approved;
    r.approvedSec += x.approvedSec ?? 0;
    r.returned += x.returned;
    days.set(x.day, r);
  }
  return { cols: d.reviewers, rows: [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1)) };
});
const ACTION = { approve: ['通过', 'tag ok'], return: ['打回', 'tag warn'], void: ['作废', 'tag bad'] } as Record<string, [string, string]>;
const drawerWorker = computed(() => (drawer.value?.kind === 'worker' ? data.value?.workers.find((w) => Number(w.id) === drawer.value!.id) ?? null : null));
const workerName = computed(() => new Map((data.value?.workers ?? []).map((w) => [Number(w.id), w.name as string])));
const workerById = computed(() => new Map((data.value?.workers ?? []).map((w) => [Number(w.id), w])));
const countyPeople = computed(() => (drawer.value?.kind === 'county' ? (data.value?.cross ?? []).filter((x) => x.gid === drawer.value!.id).sort((a, b) => b.approvedSec - a.approvedSec) : []));
const workerCounties = computed(() => (drawer.value?.kind === 'worker' ? (data.value?.cross ?? []).filter((x) => x.uid === drawer.value!.id).sort((a, b) => b.approvedSec - a.approvedSec) : []));
const detailDays = computed(() => {
  const m = new Map(((detail.value?.days ?? []) as Row[]).map((d) => [d.day, Number(d.sec) || 0]));
  return (data.value?.days ?? []).map((d) => ({ day: d.day as string, value: m.get(d.day) ?? 0 }));
});
const pkgStatus = (p: Row) => (p.status === 'open' && !p.published ? UNPUBLISHED : PACKAGE_STATUS[p.status] ?? { label: p.status, tone: 'st' });
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>数据大屏</h1>
        <div class="sub">实际时长 = 审核通过的录音的音频文件时长（与兼职列表、结算表一致）；表格里时长单位是小时，鼠标放上去看精确值<template v-if="data"> · 更新于 {{ fmtDateTime(data.generatedAt) }}</template></div>
      </div>
      <div class="row">
        <button class="btn" :disabled="loading" @click="load"><Icon name="refresh" /> {{ loading ? '加载中…' : '刷新' }}</button>
        <a class="btn primary" :href="xlsxUrl"><Icon name="download" /> 导出 Excel</a>
      </div>
    </div>

    <div class="filters">
      <select v-model="filter.batchId" class="input">
        <option value="">全部批次</option>
        <option v-for="b in options.batches" :key="b.id" :value="String(b.id)">{{ b.name }}（{{ b.phase }}）</option>
      </select>
      <select v-model="filter.phase" class="input">
        <option value="">全部阶段</option>
        <option value="试录">试录</option>
        <option value="正式">正式</option>
      </select>
      <select v-model="filter.orgId" class="input">
        <option value="">全部组织</option>
        <option v-for="o in options.orgs" :key="o.id" :value="String(o.id)">{{ o.name }}</option>
        <option value="none">未分组</option>
      </select>
      <span class="sep" />
      <span class="small muted">期间</span>
      <button v-for="n in [7, 30, 90]" :key="n" class="btn sm" :class="{ on: quickOn(n) }" @click="quick(n)">近 {{ n }} 天</button>
      <input v-model="filter.from" type="date" class="input" />
      <span class="small muted">至</span>
      <input v-model="filter.to" type="date" class="input" />
      <span class="small muted" title="期间只影响“期间录音 / 期间通过”、每日趋势和审核统计；其它是截至现在的累计">（只影响期间指标和趋势）</span>
    </div>

    <div class="tabs panel">
      <button v-for="[k, label] in TABS" :key="k" :class="{ on: tab === k }" @click="tab = k">{{ label }}
        <span v-if="k === 'review' && T.pkgSubmitted" class="tag warn">{{ T.pkgSubmitted }}</span>
      </button>
    </div>

    <p v-if="!data" class="muted">{{ loading ? '加载中…' : '' }}</p>
    <template v-if="data">
      <!-- ================= 总览 ================= -->
      <template v-if="tab === 'overview'">
        <div class="kpis">
          <div class="kpi" :title="`${T.recorded} / ${T.sentences} 句`"><div class="l">句子进度</div><div class="v">{{ pct(T.recorded, T.sentences) }}</div><div class="s">已录 {{ T.recorded }} / {{ T.sentences }} 句 · {{ T.countiesWithTask }} 个区县有任务</div></div>
          <div class="kpi" :title="fmtHours(T.approvedSec)"><div class="l">实际时长（已通过）</div><div class="v ok">{{ hh(T.approvedSec) }}<small>小时</small></div><div class="s">{{ T.approved }} 条 · 有效发声 {{ hh(T.voiceSec) }} 小时</div></div>
          <div class="kpi" :title="fmtHours(T.pushedSec)"><div class="l">已推甲方</div><div class="v">{{ hh(T.pushedSec) }}<small>小时</small></div><div class="s">已交付 {{ hh(T.exportedSec) }} 小时</div></div>
          <div class="kpi"><div class="l">期间（{{ filter.from.slice(5) }} 至 {{ filter.to.slice(5) }}）</div><div class="v">{{ hh(T.periodRecordedSec) }}<small>小时录音</small></div><div class="s">审核通过 {{ hh(T.periodApprovedSec) }} 小时 · 新注册 {{ T.joinedInPeriod }} 人</div></div>
          <div class="kpi"><div class="l">兼职</div><div class="v">{{ T.workers }}<small>人在用</small></div><div class="s">录过音 {{ T.recorders }} · 近 7 天 {{ T.active7 }} · 近 30 天 {{ T.active30 }}</div></div>
          <div class="kpi" :title="fmtHours(T.avgApprovedSecPerRecorder)"><div class="l">人均实际时长</div><div class="v">{{ hh(T.avgApprovedSecPerRecorder) }}<small>小时</small></div><div class="s">按录过音的人算 · 注册未录 {{ T.neverRecorded }} 人</div></div>
          <div class="kpi"><div class="l">待审核</div><div class="v" :class="{ warn: T.pkgSubmitted }">{{ T.pkgSubmitted }}<small>个包</small></div><div class="s">最久等了 {{ ago(T.backlogOldestAt) }} · 期间平均 {{ dur(T.reviewWaitAvgSec) }}</div></div>
          <div class="kpi"><div class="l">质量</div><div class="v" :class="{ bad: T.rejected }">{{ T.rejected }}<small>句甲方退回</small></div><div class="s">审核退回 {{ T.reviewRejected }} 句 · 机检不过 {{ T.machineFailed }} 次 · 强制提交 {{ T.forced }}</div></div>
        </div>

        <div v-if="alerts.length" class="panel">
          <div class="panel-head"><b>需要关注</b><span class="small muted">点一下跳到对应视角</span></div>
          <div class="alerts">
            <button v-for="(a, i) in alerts" :key="i" class="alert" :class="a.tone" @click="a.go()"><Icon name="alert" /> {{ a.text }} <Icon name="chevron" /></button>
          </div>
        </div>

        <div class="two">
          <div class="panel">
            <div class="panel-head"><b>时长去向</b><span class="small muted">从录制到推给甲方，每一段现在有多少小时</span></div>
            <div class="pipe">
              <div class="pipe-bar"><div v-for="p in pipeline" :key="p.key" :class="p.cls" :style="{ width: `${p.w}%` }" :title="`${p.label} ${hh(p.sec)} 小时`" /></div>
              <div class="pipe-legend">
                <div v-for="p in pipeline" :key="p.key"><i :class="p.cls" />{{ p.label }}<b>{{ hh(p.sec) }}</b></div>
              </div>
            </div>
          </div>
          <div class="panel">
            <div class="panel-head"><b>任务包状态</b><span class="small muted">共 {{ pkgDist.reduce((s, p) => s + p.n, 0) }} 个 · 被打回过 {{ T.pkgReturned }} · 超时未交 {{ T.pkgOverdue }}</span></div>
            <div class="pipe">
              <div class="pipe-bar"><div v-for="p in pkgDist" :key="p.label" :class="p.cls" :style="{ width: `${p.w}%` }" :title="`${p.label} ${p.n} 个`" /></div>
              <div class="pipe-legend">
                <div v-for="p in pkgDist" :key="p.label"><i :class="p.cls" />{{ p.label }}<b>{{ p.n }}</b></div>
              </div>
            </div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <b>每日趋势 <span class="small muted" style="font-weight: 400">{{ filter.from }} 至 {{ filter.to }}</span></b>
            <div class="seg"><button v-for="[k, label] in METRICS" :key="k" :class="{ on: metric === k }" @click="metric = k">{{ label }}</button></div>
          </div>
          <TrendBars :days="trend" :fmt="trendFmt" />
        </div>

        <div class="two">
          <div class="panel">
            <div class="panel-head"><b>区县 实际时长前 10</b><button class="link" @click="tab = 'region'">全部区县</button></div>
            <table class="grid">
              <tbody>
                <tr v-for="c in [...data.counties].sort((a, b) => b.approvedSec - a.approvedSec).slice(0, 10)" :key="c.id" class="clickable" @click="openCounty(c.id)">
                  <td>{{ place(c) }}</td><td style="width: 45%"><div class="hbar"><div :style="{ width: `${(c.approvedSec / Math.max(1, data.counties[0] ? Math.max(...data.counties.map((x) => x.approvedSec)) : 1)) * 100}%` }" /></div></td><td class="num"><b>{{ hh(c.approvedSec) }}</b></td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="panel">
            <div class="panel-head"><b>兼职 实际时长前 10</b><button class="link" @click="tab = 'worker'">全部兼职</button></div>
            <table class="grid">
              <tbody>
                <tr v-for="w in data.workers.slice(0, 10)" :key="w.id" class="clickable" @click="openWorker(w.id)">
                  <td>{{ w.name }} <span class="muted small">{{ w.orgName ?? '' }}</span></td><td style="width: 45%"><div class="hbar"><div :style="{ width: `${(w.approvedSec / Math.max(1, data.workers[0]?.approvedSec ?? 1)) * 100}%` }" /></div></td><td class="num"><b>{{ hh(w.approvedSec) }}</b></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>

      <!-- ================= 地区 ================= -->
      <div v-else-if="tab === 'region'" class="panel">
        <div class="toolbar">
          <div class="seg"><button :class="{ on: level === 'area' && !scope.area }" @click="setLevel('area')">按片区</button><button :class="{ on: level === 'city' && !scope.city }" @click="setLevel('city')">按市</button><button :class="{ on: level === 'county' && !scope.area && !scope.city }" @click="setLevel('county')">按区县</button></div>
          <span v-if="scope.area || scope.city" class="crumb small">
            <button class="link" @click="setLevel('area')">全部片区</button>
            <template v-if="scope.area"> / <button class="link" @click="scope = { area: scope.area }; level = 'city'">{{ scope.area }}</button></template>
            <template v-if="scope.city"> / <b>{{ scope.city }}</b></template>
          </span>
          <input v-model="regionQ" class="input" placeholder="搜索地区" style="width: 160px" />
          <span class="small muted">排序</span>
          <select v-model="regionSort" class="input">
            <option value="approvedSec">实际时长</option>
            <option value="periodRecordedSec">期间录音</option>
            <option value="reviewSec">待审核</option>
            <option value="pushedSec">已推甲方</option>
            <option value="progress">句子进度</option>
            <option value="recorders">参与人数</option>
            <option value="registered">注册人数</option>
            <option value="pkgOpen">待领取包</option>
            <option value="pkgUnpublished">未发布包</option>
            <option value="pkgOverdue">超时未交</option>
            <option value="reviewRejected">审核退回</option>
            <option value="rejected">甲方退回</option>
            <option value="demoOff">年龄 / 性别偏离要求</option>
            <option value="lastAt">最久没人录</option>
            <option value="label">地区</option>
          </select>
          <label class="row small"><input v-model="regionOnlyActive" type="checkbox" /> 只看有任务或有人的</label>
          <span class="grow" />
          <span class="small muted">{{ level === 'county' ? '点区县看详情' : '点一行看下一级' }}</span>
        </div>
        <div class="scroll">
          <table class="grid">
            <thead>
              <tr>
                <th>{{ { area: '片区', city: '市', county: '区县' }[level] }}</th><th v-if="level !== 'county'">区县数</th><th v-else>片区</th>
                <th title="家乡在这里的在用兼职">注册</th><th title="在这里录过音的人">参与</th><th>句子进度</th>
                <th title="待领取 / 录制中 / 待审核 / 已通过（未发布另计）">任务包</th>
                <th style="min-width: 200px">实际 · 待审核 · 录制中</th>
                <th title="按有效录音时长（录制中 + 待审核 + 已通过）。甲方要求：老年（60 岁以上）40%、中年（40～59）30%、青年（20～39）30%，各上下浮动 20%；超出范围标橙">年龄段<br /><span class="th-sub">老 / 中 / 青</span></th>
                <th :title="`按有效录音时长；甲方要求单一性别不超过 ${GENDER_MAX * 100}%`">性别<br /><span class="th-sub">男 / 女</span></th>
                <th>有效发声</th><th>期间录音</th><th>已推甲方</th><th>审核退回</th><th>甲方退回</th><th>最近录音</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in regionRows" :key="r.key" class="clickable" @click="drillRegion(r)">
                <td><b>{{ r.label }}</b><Icon v-if="level !== 'county'" name="chevron" class="muted" /></td>
                <td v-if="level !== 'county'">{{ r.counties }}</td><td v-else class="small">{{ r.area || '—' }}</td>
                <td>{{ r.registered }}</td><td>{{ r.recorders }}</td>
                <td>
                  <div class="meter2" :title="`已录 ${r.recorded} / ${r.sentences} 句，其中审核通过 ${r.approved} 条`">
                    <div class="m-ok" :style="{ width: r.sentences ? `${(r.approved / r.sentences) * 100}%` : '0' }" />
                    <div class="m-rec" :style="{ width: r.sentences ? `${(Math.max(0, r.recorded - r.approved) / r.sentences) * 100}%` : '0' }" />
                  </div>
                  <span class="small">{{ pct(r.recorded, r.sentences) }} <span class="muted">通过 {{ pct(r.approved, r.sentences) }}</span></span>
                </td>
                <td class="small">{{ r.pkgOpen }} / {{ r.pkgClaimed }} / {{ r.pkgSubmitted }} / {{ r.pkgApproved }}<span v-if="r.pkgUnpublished" class="muted">（未发布 {{ r.pkgUnpublished }}）</span><span v-if="r.pkgOverdue" class="bad">（超时 {{ r.pkgOverdue }}）</span></td>
                <td>
                  <div class="stack">
                    <div class="s-ok" :style="{ width: `${(r.approvedSec / regionMax) * 100}%` }" />
                    <div class="s-review" :style="{ width: `${(r.reviewSec / regionMax) * 100}%` }" />
                    <div class="s-active" :style="{ width: `${(r.activeSec / regionMax) * 100}%` }" />
                  </div>
                  <span class="small" :title="`实际 ${fmtHours(r.approvedSec)} · 待审核 ${fmtHours(r.reviewSec)} · 录制中 ${fmtHours(r.activeSec)}`"><b>{{ hh(r.approvedSec) }}</b> · {{ hh(r.reviewSec) }} · {{ hh(r.activeSec) }}</span>
                </td>
                <td class="small nowrap" :title="demoTitle(r)">
                  <template v-if="demoCheck(demoSec(r)).ageKnown"><template v-for="(a, i) in demoCheck(demoSec(r)).ages" :key="a.key"><template v-if="i"> / </template><span :class="a.ok ? '' : 'warn b'">{{ share(a.share) }}</span></template></template>
                  <span v-else class="muted">—</span>
                </td>
                <td class="small nowrap" :title="demoTitle(r)">
                  <span v-if="demoCheck(demoSec(r)).genderKnown" :class="demoCheck(demoSec(r)).gender.ok ? '' : 'warn b'">{{ share(demoCheck(demoSec(r)).gender.maleShare) }} / {{ share(demoCheck(demoSec(r)).gender.femaleShare) }}</span>
                  <span v-else class="muted">—</span>
                </td>
                <td>{{ hh(r.voiceSec) }}</td><td>{{ hh(r.periodRecordedSec) }}</td>
                <td>{{ hh(r.pushedSec) }}</td>
                <td><span v-if="r.reviewRejected">{{ r.reviewRejected }} 句</span><span v-else class="muted">—</span></td>
                <td><span v-if="r.rejected" class="bad">{{ r.rejected }} 句</span><span v-else class="muted">—</span></td>
                <td class="small">{{ r.lastAt ? ago(r.lastAt) + '前' : '—' }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td><b>合计 {{ regionRows.length }} 个</b></td><td>{{ level !== 'county' ? regionRows.reduce((s, r) => s + r.counties, 0) : '' }}</td>
                <td>{{ regionTotal.registered }}</td><td>{{ regionTotal.recorders }}</td>
                <td class="small">{{ pct(regionTotal.recorded, regionTotal.sentences) }} <span class="muted">{{ regionTotal.recorded }}/{{ regionTotal.sentences }}</span></td>
                <td class="small">{{ regionTotal.pkgOpen }} / {{ regionTotal.pkgClaimed }} / {{ regionTotal.pkgSubmitted }} / {{ regionTotal.pkgApproved }}</td>
                <td><b>{{ hh(regionTotal.approvedSec) }}</b> · {{ hh(regionTotal.reviewSec) }} · {{ hh(regionTotal.activeSec) }}</td>
                <td class="small nowrap" :title="demoTitle(regionTotal)">
                  <template v-if="demoCheck(demoSec(regionTotal)).ageKnown"><template v-for="(a, i) in demoCheck(demoSec(regionTotal)).ages" :key="a.key"><template v-if="i"> / </template><span :class="a.ok ? '' : 'warn b'">{{ share(a.share) }}</span></template></template>
                  <span v-else class="muted">—</span>
                </td>
                <td class="small nowrap" :title="demoTitle(regionTotal)">
                  <span v-if="demoCheck(demoSec(regionTotal)).genderKnown" :class="demoCheck(demoSec(regionTotal)).gender.ok ? '' : 'warn b'">{{ share(demoCheck(demoSec(regionTotal)).gender.maleShare) }} / {{ share(demoCheck(demoSec(regionTotal)).gender.femaleShare) }}</span>
                  <span v-else class="muted">—</span>
                </td>
                <td>{{ hh(regionTotal.voiceSec) }}</td><td>{{ hh(regionTotal.periodRecordedSec) }}</td><td>{{ hh(regionTotal.pushedSec) }}</td>
                <td>{{ regionTotal.reviewRejected }}</td><td>{{ regionTotal.rejected }}</td><td />
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="legend small muted"><span><i class="s-ok" />实际时长（已通过）</span><span><i class="s-review" />待审核</span><span><i class="s-active" />录制中</span><span><i class="m-ok" />句子已通过</span><span><i class="m-rec" />已录未通过</span><span>参与人数按录过音算，片区 / 市合计时同一人在多个区县会重复计</span><span>年龄段、性别按有效录音时长算，橙色 = 超出甲方要求范围（老 32%～48%、中 24%～36%、青 24%～36%，单一性别 ≤ 70%）；鼠标放上去看小时数和人数</span></div>
      </div>

      <!-- ================= 兼职 ================= -->
      <div v-else-if="tab === 'worker'" class="panel">
        <div class="toolbar">
          <input v-model="workerQ" class="input" placeholder="姓名、手机号、组织、家乡" style="width: 200px" />
          <span class="small muted">排序</span>
          <select v-model="workerSort" class="input">
            <option value="approvedSec">实际时长</option>
            <option value="periodRecordedSec">期间录音</option>
            <option value="periodApprovedSec">期间通过</option>
            <option value="reviewSec">待审核</option>
            <option value="activeSec">录制中</option>
            <option value="recordings">录音条数</option>
            <option value="rejectRate">审核退回率</option>
            <option value="reviewRejected">审核退回句</option>
            <option value="rejected">甲方退回</option>
            <option value="lastAt">最近录音</option>
            <option value="createdAt">注册时间</option>
          </select>
          <label class="row small"><input v-model="workerOnlyIdle" type="checkbox" /> 只看注册后没录过的</label>
          <span v-if="filter.orgId" class="tag blue">{{ filter.orgId === 'none' ? '未分组' : options.orgs.find((o) => String(o.id) === filter.orgId)?.name }} <button class="link" @click="filter.orgId = ''">×</button></span>
          <span class="grow" />
          <span class="small muted">点一行看这个人的详情</span>
        </div>
        <div class="scroll">
          <table class="grid">
            <thead><tr><th>#</th><th>姓名</th><th>性别 · 年龄</th><th>组织</th><th>家乡</th><th>录过的区县</th><th style="min-width: 200px">实际 · 待审核 · 录制中</th><th>有效发声</th><th>期间录音</th><th>任务包<br /><span class="th-sub">通过 / 待审 / 进行</span></th><th title="审核打回重录的句子 / 退回率">审核退回</th><th>机检不过</th><th>甲方退回</th><th>最近录音</th></tr></thead>
            <tbody>
              <tr v-for="(w, i) in (workerAll ? workerRows : workerRows.slice(0, 100))" :key="w.id" class="clickable" :class="{ dim: !w.active }" @click="openWorker(w.id)">
                <td class="small muted">{{ i + 1 }}</td>
                <td><b>{{ w.name }}</b><span v-if="!w.active" class="small muted">（停用）</span></td>
                <td class="small nowrap">{{ genderText(w.gender) }} · {{ ageText(w.age) }}</td>
                <td class="small">{{ w.orgName ?? '未分组' }}</td>
                <td class="small">{{ w.homeCity || w.homeProvince }} {{ w.homeCounty }}</td>
                <td class="small">{{ w.counties.map((g: number) => countyName.get(g)).filter(Boolean).join('、') || '—' }}</td>
                <td>
                  <div class="stack">
                    <div class="s-ok" :style="{ width: `${(w.approvedSec / workerMax) * 100}%` }" />
                    <div class="s-review" :style="{ width: `${(w.reviewSec / workerMax) * 100}%` }" />
                    <div class="s-active" :style="{ width: `${(w.activeSec / workerMax) * 100}%` }" />
                  </div>
                  <span class="small" :title="`实际 ${fmtHours(w.approvedSec)}`"><b>{{ hh(w.approvedSec) }}</b> · {{ hh(w.reviewSec) }} · {{ hh(w.activeSec) }}</span>
                </td>
                <td>{{ hh(w.voiceSec) }}</td><td>{{ hh(w.periodRecordedSec) }}</td>
                <td class="small">{{ w.pkgApproved }} / {{ w.pkgSubmitted }} / {{ w.pkgClaimed }}<span v-if="w.pkgOverdue" class="bad">（超时 {{ w.pkgOverdue }}）</span></td>
                <td class="small"><template v-if="w.reviewRejected">{{ w.reviewRejected }} 句 <span :class="w.reviewRejected / (w.recordings + w.reviewRejected) > 0.2 ? 'bad' : 'muted'">{{ pct(w.reviewRejected, w.recordings + w.reviewRejected) }}</span></template><span v-else class="muted">—</span></td>
                <td class="small">{{ w.machineFailed || '—' }}</td>
                <td><span v-if="w.rejected" class="bad">{{ w.rejected }} 句</span><span v-else class="muted">—</span></td>
                <td class="small">{{ w.lastAt ? ago(w.lastAt) + '前' : '没录过' }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td /><td><b>合计 {{ workerRows.length }} 人</b></td><td /><td /><td />
                <td><b>{{ hh(workerTotal.approvedSec) }}</b> · {{ hh(workerTotal.reviewSec) }} · {{ hh(workerTotal.activeSec) }}</td>
                <td>{{ hh(workerTotal.voiceSec) }}</td><td>{{ hh(workerTotal.periodRecordedSec) }}</td><td>{{ workerTotal.pkgApproved }}</td>
                <td>{{ workerTotal.reviewRejected }}</td><td>{{ workerTotal.machineFailed }}</td><td>{{ workerTotal.rejected }}</td><td />
              </tr>
            </tfoot>
          </table>
        </div>
        <div v-if="workerRows.length > 100" class="toolbar" style="border: 0"><button class="btn sm" @click="workerAll = !workerAll">{{ workerAll ? '只看前 100 名' : `显示全部 ${workerRows.length} 人` }}</button></div>
      </div>

      <!-- ================= 组织 ================= -->
      <div v-else-if="tab === 'org'" class="panel">
        <div class="toolbar"><span class="small muted">点一个组织看它的兼职（同时把上方组织筛选设成它）</span></div>
        <table class="grid">
          <thead><tr><th>组织</th><th>兼职人数</th><th>录过音</th><th>近 7 天录过</th><th>实际时长</th><th>人均实际</th><th>有效发声</th><th>待审核</th><th>录制中</th><th>期间录音</th><th>已推甲方</th><th>审核退回</th><th>甲方退回</th></tr></thead>
          <tbody>
            <tr v-for="o in data.orgs" :key="o.name" class="clickable" @click="showOrg(o)">
              <td><b>{{ o.name }}</b></td><td>{{ o.workers }}</td><td>{{ o.recorders }}</td><td>{{ o.active7 }}</td>
              <td><b>{{ hh(o.approvedSec) }}</b></td><td>{{ o.recorders ? hh(o.approvedSec / o.recorders) : '—' }}</td><td>{{ hh(o.voiceSec) }}</td>
              <td>{{ hh(o.reviewSec) }}</td><td>{{ hh(o.activeSec) }}</td><td>{{ hh(o.periodRecordedSec) }}</td><td>{{ hh(o.pushedSec) }}</td>
              <td>{{ o.reviewRejected || '—' }}</td><td><span v-if="o.rejected" class="bad">{{ o.rejected }} 句</span><span v-else class="muted">—</span></td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td><b>合计</b></td><td>{{ data.orgs.reduce((s, o) => s + o.workers, 0) }}</td><td>{{ data.orgs.reduce((s, o) => s + o.recorders, 0) }}</td><td>{{ data.orgs.reduce((s, o) => s + o.active7, 0) }}</td>
              <td><b>{{ hh(data.orgs.reduce((s, o) => s + o.approvedSec, 0)) }}</b></td><td /><td>{{ hh(data.orgs.reduce((s, o) => s + o.voiceSec, 0)) }}</td>
              <td>{{ hh(data.orgs.reduce((s, o) => s + o.reviewSec, 0)) }}</td><td>{{ hh(data.orgs.reduce((s, o) => s + o.activeSec, 0)) }}</td><td>{{ hh(data.orgs.reduce((s, o) => s + o.periodRecordedSec, 0)) }}</td>
              <td>{{ hh(data.orgs.reduce((s, o) => s + o.pushedSec, 0)) }}</td><td>{{ data.orgs.reduce((s, o) => s + o.reviewRejected, 0) }}</td><td>{{ data.orgs.reduce((s, o) => s + o.rejected, 0) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <!-- ================= 审核 ================= -->
      <template v-else-if="tab === 'review'">
        <div class="kpis">
          <div class="kpi"><div class="l">待审核</div><div class="v" :class="{ warn: T.pkgSubmitted }">{{ T.pkgSubmitted }}<small>个包</small></div><div class="s">{{ hh(T.reviewSec) }} 小时 · 最久等了 {{ ago(T.backlogOldestAt) }}</div></div>
          <div class="kpi"><div class="l">期间审完</div><div class="v">{{ T.reviewedInPeriod }}<small>个包通过</small></div><div class="s">打回 {{ T.reviewReturnedInPeriod }} 次</div></div>
          <div class="kpi"><div class="l">提交到审完（期间）</div><div class="v">{{ dur(T.reviewWaitAvgSec) }}</div><div class="s">最长 {{ dur(T.reviewWaitMaxSec) }}</div></div>
          <div class="kpi"><div class="l">一次通过率</div><div class="v">{{ pct(T.pkgApproved - (T.pkgApprovedReturned ?? 0), T.pkgApproved) }}</div><div class="s">已通过 {{ T.pkgApproved }} 个包里没被打回过的（打回过 {{ T.pkgApprovedReturned ?? 0 }} 个）</div></div>
        </div>
        <div class="panel">
          <div class="panel-head"><b>审核人（{{ filter.from }} 至 {{ filter.to }}）</b><span class="small muted">按操作记录统计；审核时长 = 通过的包里有效录音的音频总长；点一行看这个人审了哪些包</span></div>
          <table class="grid">
            <thead><tr><th>审核人</th><th>通过包数</th><th>通过句数</th><th title="通过的包里有效录音的音频总长">审核时长</th><th>打回次数</th><th>打回句数</th><th>作废</th><th>最近一次</th></tr></thead>
            <tbody>
              <tr v-for="r in data.reviewers" :key="r.id" class="clickable" @click="openReviewer(Number(r.id))"><td><b>{{ r.name }}</b></td><td>{{ r.approved }}</td><td>{{ r.approvedSentences }}</td><td :title="fmtHours(r.approvedSec)"><b>{{ hh(r.approvedSec) }}</b> 小时</td><td>{{ r.returned }}</td><td>{{ r.returnedSentences }}</td><td>{{ r.voided || '—' }}</td><td class="small">{{ fmtDateTime(r.lastAt) }}</td></tr>
              <tr v-if="!data.reviewers.length"><td colspan="8" class="muted">这段时间没有审核记录</td></tr>
            </tbody>
          </table>
        </div>
        <div v-if="revMatrix.rows.length" class="panel">
          <div class="panel-head"><b>每天每个审核员</b><span class="small muted">每格：通过的包数（句数 · 审核时长）· 打回次数；点审核员看明细</span></div>
          <div class="scroll">
            <table class="grid">
              <thead><tr><th>日期</th><th v-for="c in revMatrix.cols" :key="c.id"><button class="link" @click="openReviewer(Number(c.id))">{{ c.name }}</button></th><th>当天合计</th></tr></thead>
              <tbody>
                <tr v-for="r in revMatrix.rows" :key="r.day">
                  <td>{{ r.day }}</td>
                  <td v-for="c in revMatrix.cols" :key="c.id" class="small">
                    <template v-if="r.cells.get(Number(c.id))">
                      <span v-if="r.cells.get(Number(c.id))!.approved">通过 <b>{{ r.cells.get(Number(c.id))!.approved }}</b> 包<span class="muted">（{{ r.cells.get(Number(c.id))!.approvedSentences }} 句 · {{ hh(r.cells.get(Number(c.id))!.approvedSec) }} 小时）</span></span>
                      <span v-if="r.cells.get(Number(c.id))!.returned" class="warn"> · 打回 {{ r.cells.get(Number(c.id))!.returned }}</span>
                    </template>
                    <span v-else class="muted">—</span>
                  </td>
                  <td class="small"><b>{{ r.approved }}</b> 包<span class="muted">（{{ hh(r.approvedSec) }} 小时）</span><span v-if="r.returned" class="warn"> · 打回 {{ r.returned }}</span></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="panel">
          <div class="panel-head"><b>待审积压（{{ data.backlog.length }}）</b><RouterLink to="/admin/review">去审核</RouterLink></div>
          <div class="scroll">
            <table class="grid">
              <thead><tr><th>已等待</th><th>区县 · 包</th><th>批次</th><th>兼职</th><th>句数</th><th>录音时长</th><th>打回过</th><th title="最近一次打回的人，建议由 TA 复审">上次打回</th><th>正在审</th><th /></tr></thead>
              <tbody>
                <tr v-for="b in data.backlog" :key="b.id">
                  <td :class="{ bad: Date.now() - new Date(b.submittedAt).getTime() > 86400000 }">{{ ago(b.submittedAt) }}</td>
                  <td><button class="link" @click="openCounty(Number(b.regionId))">{{ place(b) }}</button> · {{ pkgName(b as any) }}</td>
                  <td class="small">{{ b.batchName }}</td><td>{{ b.workerName ?? '—' }}</td><td>{{ b.size }}</td><td>{{ fmtHours(b.durationSec) }}</td>
                  <td>{{ b.returnedCount ? `${b.returnedCount} 次` : '—' }}</td>
                  <td><button v-if="b.lastReviewer" class="link" @click="openReviewer(Number(b.lastReviewerId))">{{ b.lastReviewer }}</button><span v-else class="muted">—</span></td>
                  <td><span v-for="n in b.reviewing" :key="n" class="tag warn">{{ n }}</span></td>
                  <td><RouterLink :to="`/admin/review/${b.id}`">审核</RouterLink></td>
                </tr>
                <tr v-if="!data.backlog.length"><td colspan="10" class="muted">没有待审核的包</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>

      <!-- ================= 交付 ================= -->
      <template v-else-if="tab === 'delivery'">
        <div class="kpis">
          <div class="kpi"><div class="l">已推甲方</div><div class="v">{{ hh(T.pushedSec) }}<small>小时</small></div><div class="s">有效发声 {{ hh(T.pushedVoiceSec) }} 小时</div></div>
          <div class="kpi"><div class="l">已交付（生成过交付包）</div><div class="v">{{ hh(T.exportedSec) }}<small>小时</small></div><div class="s">其中未推甲方 {{ hh(Math.max(0, T.exportedSec - T.pushedSec)) }} 小时</div></div>
          <div class="kpi"><div class="l">已通过未交付</div><div class="v">{{ hh(Math.max(0, T.approvedSec - T.exportedSec)) }}<small>小时</small></div><div class="s">满门槛可推的区县 {{ delivery.filter((d) => d.ok).length }} 个</div></div>
          <div class="kpi"><div class="l">甲方退回</div><div class="v" :class="{ bad: T.rejected }">{{ T.rejected }}<small>句</small></div><div class="s">{{ hh(T.rejectedSec) }} 小时（已扣除）</div></div>
        </div>
        <div class="panel">
          <div class="panel-head"><b>各区县推送进度</b><span class="small muted">首次推送要满 10 小时、之后每次满 30 小时（先按实际时长算，口径待甲方确认）；在批次详情里按区县选任务包推送</span></div>
          <div class="scroll">
            <table class="grid">
              <thead><tr><th>区县</th><th>实际时长</th><th>已交付</th><th>已推甲方</th><th>已通过未交付</th><th style="min-width: 220px">离下次推送门槛</th><th>甲方退回</th></tr></thead>
              <tbody>
                <tr v-for="d in delivery" :key="d.id" class="clickable" @click="openCounty(d.id)">
                  <td><b>{{ place(d) }}</b></td><td>{{ hh(d.approvedSec) }}</td><td>{{ hh(d.exportedSec) }}</td><td>{{ hh(d.pushedSec) }}</td><td><b>{{ hh(d.pending) }}</b></td>
                  <td>
                    <div class="hbar" :class="{ full: d.ok }"><div :style="{ width: `${Math.min(100, (d.pending / d.need) * 100)}%` }" /></div>
                    <span class="small"><span v-if="d.ok" class="ok">可以{{ d.first ? '首次' : '' }}推送</span><template v-else>还差 {{ hh(d.need - d.pending) }} 小时</template><span class="muted">（{{ d.first ? '首推' : '后续' }} {{ d.need / 3600 }}h）</span></span>
                  </td>
                  <td><span v-if="d.rejected" class="bad">{{ d.rejected }} 句</span><span v-else class="muted">—</span></td>
                </tr>
                <tr v-if="!delivery.length"><td colspan="7" class="muted">还没有审核通过的录音</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="panel">
          <div class="panel-head"><b>交付包（最近 100 个，不含已作废）</b><RouterLink v-if="auth.user?.role === 'admin'" to="/admin/exports">导出记录</RouterLink></div>
          <table class="grid">
            <thead><tr><th>编号</th><th>生成时间</th><th>批次</th><th>日期分区</th><th>区县数</th><th>条数</th><th>时长</th><th>甲方 OSS</th><th>操作人</th></tr></thead>
            <tbody>
              <tr v-for="e in data.exports" :key="e.id">
                <td>#{{ e.id }}</td><td class="small">{{ fmtDateTime(e.createdAt) }}</td><td class="small">{{ e.batchName }}</td><td class="mono small">ds_{{ e.options?.dsDate }}</td>
                <td>{{ e.regionIds?.length ?? '' }}</td><td>{{ e.audioCount }}</td><td>{{ hh(e.durationSec) }}</td>
                <td><span v-if="e.ossStatus === 'done'" class="tag ok">已上传 {{ fmtDateTime(e.ossFinishedAt) }}</span><span v-else-if="e.ossStatus === 'running'" class="tag blue">上传中</span><span v-else-if="e.ossStatus === 'failed'" class="tag bad">上传未完成</span><span v-else class="muted">{{ e.status === 'done' ? '未上传' : e.status === 'failed' ? '生成失败' : '生成中' }}</span></td>
                <td class="small">{{ e.createdBy }}</td>
              </tr>
              <tr v-if="!data.exports.length"><td colspan="9" class="muted">还没有交付包</td></tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>

    <!-- ================= 下钻详情 ================= -->
    <template v-if="drawer">
      <div class="drawer-mask" @click="closeDrawer" />
      <div class="drawer">
        <div class="drawer-head">
          <div class="row">
            <button v-if="history.length" class="btn sm" @click="back"><Icon name="back" /> 返回</button>
            <b v-if="drawer.kind === 'reviewer'" style="font-size: 16px">{{ drawerReviewer?.name ?? detail?.user?.name ?? '' }}<span class="muted small"> · 审核员 · {{ filter.from }} 至 {{ filter.to }}</span></b>
            <b v-else-if="drawerCounty" style="font-size: 16px">{{ place(drawerCounty) }}<span class="muted small"> · {{ drawerCounty.area || '未配置片区' }}</span></b>
            <b v-else-if="drawerWorker" style="font-size: 16px">{{ drawerWorker.name }}<span class="muted small"> · {{ drawerWorker.orgName ?? '未分组' }} · {{ drawerWorker.phone }}</span></b>
            <b v-else-if="detail?.region" style="font-size: 16px">{{ place(detail.region) }}</b>
          </div>
          <button class="btn sm" @click="closeDrawer"><Icon name="x" /></button>
        </div>
        <div class="drawer-body">
          <!-- 区县 -->
          <template v-if="drawer.kind === 'county'">
            <div v-if="drawerCounty" class="kpis small-kpis">
              <div class="kpi"><div class="l">句子进度</div><div class="v">{{ pct(drawerCounty.recorded, drawerCounty.sentences) }}</div><div class="s">{{ drawerCounty.recorded }} / {{ drawerCounty.sentences }} 句</div></div>
              <div class="kpi"><div class="l">实际时长</div><div class="v ok">{{ hh(drawerCounty.approvedSec) }}<small>小时</small></div><div class="s">待审 {{ hh(drawerCounty.reviewSec) }} · 录制中 {{ hh(drawerCounty.activeSec) }}</div></div>
              <div class="kpi"><div class="l">已推甲方</div><div class="v">{{ hh(drawerCounty.pushedSec) }}<small>小时</small></div><div class="s">已交付 {{ hh(drawerCounty.exportedSec) }}</div></div>
              <div class="kpi"><div class="l">人</div><div class="v">{{ drawerCounty.recorders }}<small>人录过</small></div><div class="s">家乡在这里 {{ drawerCounty.registered }} 人</div></div>
            </div>
            <div v-if="drawerCounty" class="demo-box">
              <div class="small muted">发音人结构（按有效录音时长：录制中 + 待审核 + 已通过；甲方要求老 40% / 中 30% / 青 30% 各上下浮动 20%，单一性别 ≤ 70%）</div>
              <table class="grid">
                <thead><tr><th /><th>人数</th><th>录音时长</th><th>占比</th><th>要求</th></tr></thead>
                <tbody>
                  <tr v-for="a in demoCheck(demoSec(drawerCounty)).ages" :key="a.key" :class="{ off: !a.ok }">
                    <td>{{ a.name }}</td><td>{{ drawerCounty.demo?.people?.[a.key] ?? 0 }}</td><td>{{ hh(a.value) }} 小时</td>
                    <td><b :class="a.ok ? '' : 'warn'">{{ demoCheck(demoSec(drawerCounty)).ageKnown ? share(a.share) : '—' }}</b></td><td class="muted">{{ share(a.lo) }}～{{ share(a.hi) }}</td>
                  </tr>
                  <tr v-for="g in (['male', 'female'] as const)" :key="g" :class="{ off: !demoCheck(demoSec(drawerCounty)).gender.ok }">
                    <td>{{ g === 'male' ? '男' : '女' }}</td><td>{{ drawerCounty.demo?.people?.[g] ?? 0 }}</td><td>{{ hh(demoSec(drawerCounty)[g]) }} 小时</td>
                    <td><b :class="demoCheck(demoSec(drawerCounty)).gender.ok ? '' : 'warn'">{{ demoCheck(demoSec(drawerCounty)).genderKnown ? share(g === 'male' ? demoCheck(demoSec(drawerCounty)).gender.maleShare : demoCheck(demoSec(drawerCounty)).gender.femaleShare) : '—' }}</b></td><td class="muted">≤ 70%</td>
                  </tr>
                  <tr v-if="demoSec(drawerCounty).ageUnknown || demoSec(drawerCounty).genderUnknown" class="muted"><td>没填年龄 / 性别</td><td /><td>{{ hh(demoSec(drawerCounty).ageUnknown) }} / {{ hh(demoSec(drawerCounty).genderUnknown) }} 小时</td><td colspan="2">不计入占比</td></tr>
                </tbody>
              </table>
            </div>
            <div class="tabs sub-tabs">
              <button :class="{ on: detailTab === 'packages' }" @click="detailTab = 'packages'">任务包（{{ detail?.packages?.length ?? '…' }}）</button>
              <button :class="{ on: detailTab === 'people' }" @click="detailTab = 'people'">兼职（{{ countyPeople.length }}）</button>
              <button :class="{ on: detailTab === 'trend' }" @click="detailTab = 'trend'">每日录音</button>
            </div>
            <p v-if="!detail" class="muted">加载中…</p>
            <table v-else-if="detailTab === 'packages'" class="grid">
              <thead><tr><th>批次</th><th>包</th><th>状态</th><th>兼职</th><th>已录</th><th>时长</th><th>提交</th><th>审核</th><th>打回</th><th>甲方退回</th></tr></thead>
              <tbody>
                <tr v-for="p in detail.packages" :key="p.id">
                  <td class="small">{{ p.batchName }}</td><td>{{ pkgName(p) }}</td><td><span class="tag st" :class="pkgStatus(p).tone">{{ pkgStatus(p).label }}</span></td>
                  <td><button v-if="p.workerId" class="link" @click="openWorker(p.workerId)">{{ p.workerName }}</button><span v-else class="muted">—</span></td>
                  <td>{{ p.recorded }}/{{ p.size }}</td><td>{{ fmtHours(p.durationSec) }}</td>
                  <td class="small">{{ p.submittedAt ? fmtDateTime(p.submittedAt) : '—' }}</td><td class="small">{{ p.reviewedAt ? `${fmtDateTime(p.reviewedAt)} ${p.reviewerName ?? ''}` : '—' }}</td>
                  <td>{{ p.returnedCount || '—' }}</td><td><span v-if="p.rejected" class="bad">{{ p.rejected }}</span><span v-else class="muted">—</span></td>
                </tr>
              </tbody>
            </table>
            <table v-else-if="detailTab === 'people'" class="grid">
              <thead><tr><th>兼职</th><th>性别 · 年龄</th><th>录音条数</th><th>实际时长</th><th>有效发声</th><th>待审核</th><th>录制中</th><th>甲方退回</th><th>最近录音</th></tr></thead>
              <tbody>
                <tr v-for="x in countyPeople" :key="x.uid" class="clickable" @click="openWorker(x.uid)">
                  <td><b>{{ workerName.get(x.uid) ?? `#${x.uid}` }}</b></td><td class="small nowrap">{{ genderText(workerById.get(x.uid)?.gender) }} · {{ ageText(workerById.get(x.uid)?.age) }}</td><td>{{ x.recordings }}</td><td><b>{{ hh(x.approvedSec) }}</b></td><td>{{ hh(x.voiceSec) }}</td><td>{{ hh(x.reviewSec) }}</td><td>{{ hh(x.activeSec) }}</td>
                  <td>{{ x.rejected || '—' }}</td><td class="small">{{ x.lastAt ? ago(x.lastAt) + '前' : '—' }}</td>
                </tr>
                <tr v-if="!countyPeople.length"><td colspan="9" class="muted">还没人在这里录过音</td></tr>
              </tbody>
            </table>
            <TrendBars v-else :days="detailDays" :fmt="(v: number) => `${hh(v)} 小时`" />
          </template>

          <!-- 审核员 -->
          <template v-else-if="drawer.kind === 'reviewer'">
            <div class="kpis small-kpis">
              <div class="kpi"><div class="l">通过</div><div class="v ok">{{ drawerReviewer?.approved ?? 0 }}<small>包</small></div><div class="s">{{ drawerReviewer?.approvedSentences ?? 0 }} 句</div></div>
              <div class="kpi" :title="fmtHours(drawerReviewer?.approvedSec ?? 0)"><div class="l">审核时长</div><div class="v">{{ hh(drawerReviewer?.approvedSec ?? 0) }}<small>小时</small></div><div class="s">通过的包的音频总长</div></div>
              <div class="kpi"><div class="l">打回</div><div class="v">{{ drawerReviewer?.returned ?? 0 }}<small>次</small></div><div class="s">{{ drawerReviewer?.returnedSentences ?? 0 }} 句</div></div>
              <div class="kpi"><div class="l">作废</div><div class="v">{{ drawerReviewer?.voided ?? 0 }}<small>包</small></div><div class="s">期间内</div></div>
              <div class="kpi"><div class="l">最近一次</div><div class="v" style="font-size: 16px">{{ drawerReviewer ? fmtDateTime(drawerReviewer.lastAt) : '—' }}</div><div class="s">共审 {{ detail?.days?.length ?? 0 }} 天</div></div>
            </div>
            <div class="tabs sub-tabs">
              <button :class="{ on: detailTab === 'packages' }" @click="detailTab = 'packages'">审核记录（{{ detail?.actions?.length ?? '…' }}）</button>
              <button :class="{ on: detailTab === 'days' }" @click="detailTab = 'days'">每天</button>
            </div>
            <p v-if="!detail" class="muted">加载中…</p>
            <table v-else-if="detailTab === 'packages'" class="grid">
              <thead><tr><th>时间</th><th>操作</th><th>批次</th><th>区县 · 包</th><th>兼职</th><th>句数</th><th>包现在</th><th /></tr></thead>
              <tbody>
                <tr v-for="(a, i) in detail.actions" :key="i">
                  <td class="small">{{ fmtDateTime(a.at) }}</td>
                  <td><span :class="ACTION[a.kind]?.[1]">{{ ACTION[a.kind]?.[0] }}</span></td>
                  <td class="small">{{ a.batchName }}</td>
                  <td><button class="link" @click="openCounty(Number(a.regionId))">{{ place(a) }}</button> · {{ pkgName(a as any) }}</td>
                  <td><button v-if="a.workerId" class="link" @click="openWorker(Number(a.workerId))">{{ a.workerName }}</button><span v-else class="muted">—</span></td>
                  <td>{{ a.sentences || '—' }}</td>
                  <td><span class="tag st" :class="pkgStatus(a).tone">{{ pkgStatus(a).label }}</span></td>
                  <td><RouterLink :to="`/admin/review/${a.id}`">打开</RouterLink></td>
                </tr>
                <tr v-if="!detail.actions.length"><td colspan="8" class="muted">这段时间没有审核记录</td></tr>
              </tbody>
            </table>
            <table v-else class="grid">
              <thead><tr><th>日期</th><th>通过包数</th><th>通过句数</th><th>审核时长</th><th>打回次数</th><th>打回句数</th><th>作废</th></tr></thead>
              <tbody>
                <tr v-for="d in detail.days" :key="d.day"><td>{{ d.day }}</td><td><b>{{ d.approved }}</b></td><td>{{ d.approvedSentences }}</td><td :title="fmtHours(d.approvedSec)">{{ hh(d.approvedSec) }} 小时</td><td>{{ d.returned || '—' }}</td><td>{{ d.returnedSentences || '—' }}</td><td>{{ d.voided || '—' }}</td></tr>
              </tbody>
            </table>
          </template>

          <!-- 兼职 -->
          <template v-else>
            <div v-if="drawerWorker" class="kpis small-kpis">
              <div class="kpi"><div class="l">实际时长</div><div class="v ok">{{ hh(drawerWorker.approvedSec) }}<small>小时</small></div><div class="s">有效发声 {{ hh(drawerWorker.voiceSec) }}</div></div>
              <div class="kpi"><div class="l">待审核 / 录制中</div><div class="v">{{ hh(drawerWorker.reviewSec) }}<small>/ {{ hh(drawerWorker.activeSec) }}</small></div><div class="s">期间录音 {{ hh(drawerWorker.periodRecordedSec) }} 小时</div></div>
              <div class="kpi"><div class="l">质量</div><div class="v">{{ pct(drawerWorker.reviewRejected, drawerWorker.recordings + drawerWorker.reviewRejected) }}</div><div class="s">审核退回 {{ drawerWorker.reviewRejected }} 句 · 机检不过 {{ drawerWorker.machineFailed }} · 甲方退回 {{ drawerWorker.rejected }}</div></div>
              <div class="kpi"><div class="l">活跃</div><div class="v">{{ drawerWorker.lastAt ? ago(drawerWorker.lastAt) + '前' : '没录过' }}</div><div class="s">注册 {{ fmtDateTime(drawerWorker.createdAt) }} · 家乡 {{ drawerWorker.homeCounty }}</div></div>
            </div>
            <div class="tabs sub-tabs">
              <button :class="{ on: detailTab === 'packages' }" @click="detailTab = 'packages'">任务包（{{ detail?.packages?.length ?? '…' }}）</button>
              <button :class="{ on: detailTab === 'counties' }" @click="detailTab = 'counties'">区县（{{ workerCounties.length }}）</button>
              <button :class="{ on: detailTab === 'rejected' }" @click="detailTab = 'rejected'">甲方退回（{{ detail?.rejections?.length ?? '…' }}）</button>
              <button :class="{ on: detailTab === 'trend' }" @click="detailTab = 'trend'">每日录音</button>
            </div>
            <p v-if="!detail" class="muted">加载中…</p>
            <table v-else-if="detailTab === 'packages'" class="grid">
              <thead><tr><th>批次</th><th>区县 · 包</th><th>状态</th><th>录音</th><th>时长</th><th>已通过</th><th>领取</th><th>提交</th><th>审核</th><th>打回</th><th>审核退回句</th></tr></thead>
              <tbody>
                <tr v-for="p in detail.packages" :key="p.id">
                  <td class="small">{{ p.batchName }}</td><td>{{ place(p) }} · {{ pkgName(p) }}</td><td><span class="tag st" :class="pkgStatus(p).tone">{{ pkgStatus(p).label }}</span></td>
                  <td>{{ p.recordings }}/{{ p.size }}</td><td>{{ fmtHours(p.durationSec) }}</td><td>{{ fmtHours(p.approvedSec) }}</td>
                  <td class="small">{{ p.claimedAt ? fmtDateTime(p.claimedAt) : '—' }}</td><td class="small">{{ p.submittedAt ? fmtDateTime(p.submittedAt) : '—' }}</td><td class="small">{{ p.reviewedAt ? fmtDateTime(p.reviewedAt) : '—' }}</td>
                  <td>{{ p.returnedCount || '—' }}</td><td>{{ p.reviewRejected || '—' }}</td>
                </tr>
                <tr v-if="!detail.packages.length"><td colspan="11" class="muted">没有任务包</td></tr>
              </tbody>
            </table>
            <table v-else-if="detailTab === 'counties'" class="grid">
              <thead><tr><th>区县</th><th>录音条数</th><th>实际时长</th><th>待审核</th><th>录制中</th><th>最近录音</th></tr></thead>
              <tbody>
                <tr v-for="x in workerCounties" :key="x.gid" class="clickable" @click="openCounty(x.gid)">
                  <td><b>{{ countyName.get(x.gid) ?? `#${x.gid}` }}</b></td><td>{{ x.recordings }}</td><td><b>{{ hh(x.approvedSec) }}</b></td><td>{{ hh(x.reviewSec) }}</td><td>{{ hh(x.activeSec) }}</td><td class="small">{{ x.lastAt ? ago(x.lastAt) + '前' : '—' }}</td>
                </tr>
                <tr v-if="!workerCounties.length"><td colspan="6" class="muted">还没录过音</td></tr>
              </tbody>
            </table>
            <table v-else-if="detailTab === 'rejected'" class="grid">
              <thead><tr><th>退回时间</th><th>批次</th><th>音频编号</th><th>方言文本</th><th>时长</th><th>原因</th></tr></thead>
              <tbody>
                <tr v-for="(r, i) in detail.rejections" :key="i"><td class="small">{{ fmtDateTime(r.createdAt) }}</td><td class="small">{{ r.batchName }}</td><td class="mono small">{{ r.audioId }}</td><td class="small">{{ r.text }}</td><td>{{ Number(r.durationSec).toFixed(1) }} 秒</td><td class="small">{{ r.reason }}</td></tr>
                <tr v-if="!detail.rejections.length"><td colspan="6" class="muted">没有甲方退回</td></tr>
              </tbody>
            </table>
            <TrendBars v-else :days="detailDays" :fmt="(v: number) => `${hh(v)} 小时`" />
          </template>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 12px; }
.filters .input { width: auto; margin: 0; height: 32px; padding: 0 8px; font-size: 13px; }
.filters .sep { width: 1px; height: 20px; background: var(--line); margin: 0 4px; }
.btn.on { border-color: var(--accent); color: var(--accent); background: var(--accent-weak); }
.tabs { display: flex; gap: 4px; padding: 0 12px; margin-bottom: 16px; }
.tabs button { border: 0; background: none; padding: 12px 12px; font-size: 14px; color: var(--muted); border-bottom: 2px solid transparent; margin-bottom: -1px; display: inline-flex; gap: 4px; align-items: center; }
.tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.sub-tabs { border-bottom: 1px solid var(--line); padding: 0; margin: 4px 0 10px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; margin-bottom: 16px; }
.kpi { background: #fff; border: 1px solid var(--line); border-radius: var(--radius-lg); padding: 12px 16px; box-shadow: var(--shadow); min-width: 0; }
.kpi .l { font-size: 13px; color: var(--muted); }
.kpi .v { font-size: 24px; font-weight: 600; margin-top: 4px; color: var(--ink); font-variant-numeric: tabular-nums; white-space: nowrap; }
.kpi .v small { font-size: 13px; font-weight: 400; color: var(--muted); margin-left: 4px; }
.kpi .v.ok { color: var(--green); }
.kpi .v.warn { color: #d97706; }
.kpi .v.bad { color: var(--red, #dc2626); }
.kpi .s { font-size: 12px; color: var(--muted); margin-top: 4px; }
.small-kpis { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.small-kpis .kpi { box-shadow: none; }
.small-kpis .kpi .v { font-size: 20px; }
.two { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 16px; }
.two > .panel { min-width: 0; }
.alerts { display: flex; flex-direction: column; padding: 6px 8px; }
.alert { display: flex; align-items: center; gap: 8px; text-align: left; border: 0; background: none; padding: 8px; border-radius: 6px; font-size: 13px; color: var(--ink); }
.alert:hover { background: #f8faff; }
.alert.bad svg:first-child { color: var(--red, #dc2626); }
.alert.warn svg:first-child { color: #d97706; }
.alert svg:last-child { margin-left: auto; color: var(--faint); }
.pipe { padding: 14px 16px; }
.pipe-bar { display: flex; gap: 2px; height: 14px; border-radius: 4px; overflow: hidden; background: #f1f5f9; }
.pipe-bar > div { height: 100%; }
.pipe-legend { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 6px 16px; margin-top: 10px; font-size: 13px; }
.pipe-legend div { display: flex; align-items: center; gap: 6px; }
.pipe-legend b { margin-left: auto; font-variant-numeric: tabular-nums; }
.pipe-legend i, .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; flex: none; }
.p1 { background: #dbeafe; } .p2 { background: #93c5fd; } .p3 { background: #3b82f6; } .p4 { background: #1d4ed8; } .p5 { background: #1e3a8a; }
.q0 { background: #e5e7eb; } .q1 { background: #dbeafe; } .q2 { background: #93c5fd; } .q3 { background: #f59e0b; } .q4 { background: #2563eb; }
.seg { display: inline-flex; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; flex-wrap: wrap; }
.panel-head:has(.seg) { flex-wrap: wrap; gap: 8px; }
.panel-head b { white-space: nowrap; }
.seg button { border: 0; background: #fff; padding: 4px 10px; font-size: 12px; color: var(--muted); border-left: 1px solid var(--line); }
.seg button:first-child { border-left: 0; }
.seg button.on { background: var(--accent-weak); color: var(--accent); font-weight: 600; }
.crumb { display: inline-flex; gap: 4px; align-items: center; }
.scroll { max-height: 620px; overflow: auto; }
.scroll thead th { position: sticky; top: 0; z-index: 1; }
.scroll > table { min-width: 1100px; }
.scroll td:first-child, .scroll th { white-space: nowrap; }
tfoot td { position: sticky; bottom: 0; background: #f9fafb; border-top: 1px solid var(--line); font-weight: 500; font-size: 13px; }
td.num { text-align: right; white-space: nowrap; }
tr.dim td { color: var(--muted); }
.hbar { height: 8px; background: #f1f5f9; border-radius: 4px; overflow: hidden; min-width: 80px; }
.hbar > div { height: 100%; background: var(--accent); border-radius: 4px; }
.hbar.full > div { background: var(--green); }
.meter2 { display: flex; gap: 0; height: 6px; background: #f1f5f9; border-radius: 3px; overflow: hidden; width: 120px; margin-bottom: 2px; }
.meter2 > div { height: 100%; }
.m-ok { background: var(--accent); }
.m-rec { background: #bfdbfe; }
.stack { display: flex; gap: 2px; height: 8px; margin-bottom: 2px; }
.stack > div { height: 100%; border-radius: 2px; }
.s-ok { background: var(--accent); }
.s-review { background: #93c5fd; }
.s-active { background: #dbeafe; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 16px; padding: 8px 16px 12px; }
.legend i { margin-right: 4px; vertical-align: -1px; }
.link { border: 0; background: none; color: var(--accent); padding: 0; font-size: 13px; cursor: pointer; }
.toolbar .seg { flex: none; }
.nowrap { white-space: nowrap; }
.b { font-weight: 600; }
.demo-box { margin: 0 0 12px; }
.demo-box table { margin-top: 6px; }
.demo-box td, .demo-box th { padding: 4px 10px; }
.demo-box tr.off td:first-child { color: var(--warn, #b45309); }
</style>
