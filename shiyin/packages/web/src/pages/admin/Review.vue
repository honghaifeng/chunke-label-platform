<script setup lang="ts">
/** 任务包审核：跨批次列出待审核 / 录制中 / 已通过的任务包；点一行进入整页审核（/admin/review/:pid），待审核的可以批量通过 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { get, post } from '../../lib/api';
import { useNow } from '../../lib/now';
import { toast } from '../../lib/toast';
import { useAsk } from '../../lib/admin/ask';
import { clampPage } from '../../lib/admin/page';
import { errMsg } from '../../lib/admin/run';
import { fmtDateTime, fmtHours, fmtLeft, leftUrgent, pkgName } from '../../lib/types';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';
import Pager from '../../components/Pager.vue';
import { approvePackages, LowAccuracyError, lowAccuracyMessage } from '../../lib/admin/approve';
import TextAccuracy from '../../components/TextAccuracy.vue';
import { isReturning, undoReturn, undoReturnInfo, undoReturnMessage, type UndoReturnInfo } from '../../lib/admin/undoReturn';
import { auth } from '../../lib/auth';

interface Pkg {
  id: number; seq: number; name: string | null; size: number; status: string; claimedAt: string | null; submittedAt: string | null; deadlineAt: string | null;
  reviewedAt: string | null; returnedCount: number; batchId: number; batchName: string; province: string; city: string; county: string;
  workerId: number | null; workerName: string | null; orgName: string | null; recorded: number; forced: number; durationSec: number;
  refSec: number; textChars: number; textErrors: number; textAccuracy: number | null;
  /** 打回之后兼职新录的条数（0 才能撤销打回） */
  newSinceReturn: number;
  /** 审核员：通过的人 / 最近一次打回的人（兼职重录交回后仍保留，方便同一个人复审）；没人审过为空 */
  reviewerId: number | null; reviewerName: string | null;
  /** 正在审核这个包的人（审核页开着的） */
  reviewing: Array<{ name: string; since: string; mine: boolean }>;
}

const now = useNow();
const tab = ref<'submitted' | 'claimed' | 'approved'>('submitted');
const batchId = ref('');
const batches = ref<Array<{ id: number; name: string }>>([]);
/** 筛选：审核员（me = 我审过的，none = 还没人审过）、区县；记在本机，下次打开还是这个筛选 */
const FILTER_KEY = 'shiyin.review.filter';
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}') as { reviewer?: string; regionId?: string };
  } catch {
    return {};
  }
})();
const reviewer = ref(saved.reviewer ?? '');
const regionId = ref(saved.regionId ?? '');
const filters = ref<{ reviewers: Array<{ id: number; name: string; role: string }>; regions: Array<{ id: number; province: string; city: string; county: string }> }>({ reviewers: [], regions: [] });
const meId = computed(() => auth.user?.id ?? 0);
const isMe = (id: number | null) => !!id && id === meId.value;
const list = ref<{ items: Pkg[]; total: number; page: number; size: number } | null>(null);
const page = ref(1);
const counts = ref({ submitted: 0, claimed: 0, approved: 0 });
const picked = ref(new Set<number>());
const router = useRouter();
const openPkg = (id: number) => void router.push(`/admin/review/${id}`);
const error = ref('');

async function load() {
  error.value = '';
  try {
    const q = new URLSearchParams({ batchId: batchId.value, reviewer: reviewer.value, regionId: regionId.value }).toString();
    const [l, s, c, a] = await Promise.all([
      get<NonNullable<typeof list.value>>(`/api/review/packages?status=${tab.value}&${q}&page=${page.value}`),
      get<{ total: number }>(`/api/review/packages?status=submitted&${q}&size=1`),
      get<{ total: number }>(`/api/review/packages?status=claimed&${q}&size=1`),
      get<{ total: number }>(`/api/review/packages?status=approved&${q}&size=1`),
    ]);
    counts.value = { submitted: s.total, claimed: c.total, approved: a.total };
    // 数据变少（审完、批量通过）后当前页越界：夹回最后一页，watch(page) 会重新加载
    const p = clampPage(page.value, l.total, l.size || 1);
    if (p !== page.value) {
      page.value = p;
      return;
    }
    list.value = l;
    picked.value = new Set(l.items.filter((x) => picked.value.has(x.id)).map((x) => x.id));
  } catch (err) {
    error.value = errMsg(err);
  }
}
async function loadBatches() {
  get<typeof filters.value>('/api/review/filters').then((x) => (filters.value = x)).catch(() => undefined);
  try {
    batches.value = await get('/api/review/batches');
  } catch (err) {
    // 批次下拉加载失败不影响列表，只是不能按批次筛
    toast(`批次列表加载失败：${errMsg(err)}`, 'bad');
  }
}
onMounted(() => {
  void loadBatches();
  void load();
});
// 每 15 秒静默刷新一次，及时看到别人正在审核哪些包、哪些包刚被审完（页面在后台时不刷）
const timer = window.setInterval(() => {
  if (document.visibilityState === 'visible') void load();
}, 15_000);
onUnmounted(() => window.clearInterval(timer));
watch([tab, batchId, reviewer, regionId], () => {
  localStorage.setItem(FILTER_KEY, JSON.stringify({ reviewer: reviewer.value, regionId: regionId.value }));
  page.value = 1;
  void load();
});
watch(page, load);

const items = computed(() => list.value?.items ?? []);
const allPicked = computed(() => items.value.length > 0 && items.value.every((p) => picked.value.has(p.id)));
function pick(id: number) {
  const s = new Set(picked.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  picked.value = s;
}
const { ask, busy: askBusy, open: openAsk, confirm: runAsk, cancel: cancelAsk } = useAsk();

/** 录制中的退回包：撤销打回（先问后端能不能撤、恢复成什么） */
async function undoRow(p: Pkg) {
  let i: UndoReturnInfo;
  try {
    i = await undoReturnInfo(p.id);
  } catch (err) {
    return toast(errMsg(err), 'bad');
  }
  if (!i.ok) {
    toast(i.reason ?? '不能撤销', 'bad');
    return load();
  }
  openAsk({
    title: `撤销打回 ${p.county} · ${pkgName(p)}？`, message: undoReturnMessage(i, p.workerName), okText: '撤销打回',
    run: async () => {
      await undoReturn(p.id);
      await load();
    },
  });
}
function approvePicked(force = false, lowMsg = '') {
  const ids = [...picked.value];
  openAsk({
    title: force ? '方言文本正确率不达标，仍然通过？' : `批量通过选中的 ${ids.length} 个任务包？`, message: force ? lowMsg : '建议先抽查试听几句再批量通过。', okText: force ? '仍然通过' : '全部通过', danger: force,
    run: async () => {
      try {
        await approvePackages('/api/review/packages/approve', ids, force);
      } catch (err) {
        if (err instanceof LowAccuracyError) {
          const label = (id: number) => { const p = items.value.find((x) => x.id === id); return p ? `${p.county} ${p.name || `第 ${p.seq} 包`}` : `#${id}`; };
          return approvePicked(true, lowAccuracyMessage(err, label));
        }
        throw err;
      }
      picked.value = new Set();
      toast(`已通过 ${ids.length} 个任务包`);
      await load();
    },
  });
}
/** 别人（不是我）正在审：名字，用于把“审核”按钮变灰成“也去审” */
const othersReviewing = (p: { reviewing?: Array<{ name: string; mine: boolean }> }) => (p.reviewing ?? []).filter((v) => !v.mine).map((v) => v.name).join('、');
/** 打开了多久：x 分钟 / x 小时 */
function sinceText(t: string) {
  const m = Math.max(1, Math.round((now.value - new Date(t).getTime()) / 60000));
  return m < 60 ? `${m} 分钟` : `${(m / 60).toFixed(1)} 小时`;
}
</script>

<template>
  <div>
    <div class="page-head">
      <div><h1>任务包审核</h1><div class="sub">兼职提交任务包后在这里审核。点一行进入审核页逐句试听、修改方言文本；审核通过的录音才计入兼职的实际时长，导出时默认也只导出通过的。已通过的包也能打回重录。</div></div>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>

    <div class="panel">
      <div class="tabs">
        <button :class="{ on: tab === 'submitted' }" @click="tab = 'submitted'">待审核 <span class="badge" :class="{ hot: counts.submitted }">{{ counts.submitted }}</span></button>
        <button :class="{ on: tab === 'claimed' }" @click="tab = 'claimed'">录制中 <span class="badge">{{ counts.claimed }}</span></button>
        <button :class="{ on: tab === 'approved' }" @click="tab = 'approved'">已通过 <span class="badge">{{ counts.approved }}</span></button>
      </div>
      <div class="toolbar">
        <select v-model="batchId" class="input"><option value="">全部批次</option><option v-for="b in batches" :key="b.id" :value="String(b.id)">{{ b.name }}</option></select>
        <select v-model="regionId" class="input">
          <option value="">全部区县</option>
          <option v-for="g in filters.regions" :key="g.id" :value="String(g.id)">{{ g.city || g.province }} · {{ g.county }}</option>
        </select>
        <select v-model="reviewer" class="input" title="通过的人，或最近一次打回的人">
          <option value="">全部审核员</option>
          <option value="me">我审过的（我通过 / 我打回的）</option>
          <option value="none">还没人审过的</option>
          <option v-for="u in filters.reviewers.filter((x) => x.id !== meId)" :key="u.id" :value="String(u.id)">{{ u.name }}</option>
        </select>
        <button v-if="reviewer || regionId" class="btn sm" @click="reviewer = ''; regionId = ''">清除筛选</button>
        <span class="grow" />
        <button v-if="tab === 'submitted' && picked.size" class="btn sm primary" @click="approvePicked()"><Icon name="check" /> 批量通过（{{ picked.size }}）</button>
        <button class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr>
            <th v-if="tab === 'submitted'" style="width: 28px"><input type="checkbox" :checked="allPicked" :disabled="!items.length" @change="picked = new Set(($event.target as HTMLInputElement).checked ? items.map((p) => p.id) : [])" /></th>
            <th>批次</th><th>区县 · 包</th><th>兼职</th><th :title="tab === 'approved' ? '审核通过的人' : '最近一次打回的人；兼职重录交回后，建议由同一个人复审'">审核员</th><th>句数</th><th title="包里所有句子甲方参考时长之和">参考时长</th><th>录音时长</th><th title="审核后的方言文本与甲方原文逐字比对：总字数 · 错字数 · 错误占比；正确率低于 95% 标红">方言文本</th><th>强制提交</th>
            <th>{{ tab === 'claimed' ? '剩余时间' : tab === 'approved' ? '通过时间' : '提交时间' }}</th><th></th>
          </tr></thead>
          <tbody>
            <tr v-for="p in items" :key="p.id" class="clickable" @click="openPkg(p.id)">
              <td v-if="tab === 'submitted'" @click.stop><input type="checkbox" :checked="picked.has(p.id)" @change="pick(p.id)" /></td>
              <td class="small">{{ p.batchName }}</td>
              <td>{{ p.city || p.province }} · <b>{{ p.county }}</b> · {{ pkgName(p) }}<span v-if="p.returnedCount" class="tag warn" style="margin-left: 6px">退回过 {{ p.returnedCount }} 次</span><span v-for="v in p.reviewing" :key="v.name" class="tag" :class="v.mine ? 'blue' : 'warn'" style="margin-left: 6px" :title="`${fmtDateTime(v.since)} 打开`">{{ v.mine ? '我' : v.name }} 审核中 · {{ sinceText(v.since) }}</span></td>
              <td>{{ p.workerName }}<div v-if="p.orgName" class="small muted">{{ p.orgName }}</div></td>
              <td class="nowrap">
                <template v-if="p.reviewerName && (tab === 'approved' || p.returnedCount)">
                  <span v-if="isMe(p.reviewerId)" class="tag blue">我</span><b v-else>{{ p.reviewerName }}</b>
                  <div class="small muted">{{ tab === 'approved' ? '通过' : tab === 'submitted' ? '打回过 · 建议由 TA 复审' : '打回' }}</div>
                </template>
                <span v-else class="muted small">{{ tab === 'submitted' ? '还没人审' : '—' }}</span>
              </td>
              <td>{{ p.recorded }}/{{ p.size }}</td>
              <td>{{ p.refSec ? fmtHours(p.refSec) : '—' }}</td>
              <td>{{ fmtHours(p.durationSec) }}</td>
              <td><TextAccuracy :chars="p.textChars" :errors="p.textErrors" :accuracy="p.textAccuracy" /></td>
              <td :class="p.forced ? 'warn' : 'muted'">{{ p.forced || '—' }}</td>
              <td class="small">
                <span v-if="tab === 'claimed' && !p.deadlineAt" class="warn">退回重录，不限时</span>
                <span v-else-if="tab === 'claimed'" :class="leftUrgent(p.deadlineAt, now) ? 'bad' : 'muted'">剩 {{ fmtLeft(p.deadlineAt, now) }}</span>
                <span v-else class="muted">{{ fmtDateTime(tab === 'approved' ? p.reviewedAt : p.submittedAt) }}</span>
              </td>
              <td class="nowrap">
                <button
                  v-if="tab === 'claimed' && isReturning(p)" class="btn sm" :disabled="askBusy || p.newSinceReturn > 0"
                  :title="p.newSinceReturn ? `兼职打回后已重录 ${p.newSinceReturn} 条，不能撤销` : '审核点错了：恢复到打回前的状态'" @click.stop="undoRow(p)"
                >撤销打回</button>
                <button v-if="tab === 'submitted' && othersReviewing(p)" class="btn sm" :title="`${othersReviewing(p)} 正在审这个包，确认分工后再进去`" @click.stop="openPkg(p.id)">也去审</button>
                <button v-else class="btn sm" :class="{ primary: tab === 'submitted' }" @click.stop="openPkg(p.id)">{{ tab === 'submitted' ? '审核' : '查看' }}</button>
              </td>
            </tr>
            <tr v-if="list && !items.length"><td colspan="12" class="empty">{{ tab === 'submitted' ? '没有待审核的任务包' : '没有记录' }}</td></tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="list && list.total > list.size" v-model:page="page" :size="list.size" :total="list.total" />
    </div>

    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk" />
  </div>
</template>

<style scoped>
.tabs { display: flex; gap: 4px; padding: 0 12px; border-bottom: 1px solid var(--line); }
.tabs button { border: 0; background: none; padding: 12px 10px; font-size: 14px; color: var(--muted); border-bottom: 2px solid transparent; margin-bottom: -1px; }
.tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.badge { display: inline-block; min-width: 18px; padding: 0 6px; border-radius: 9px; background: #f3f4f6; color: var(--muted); font-size: 12px; line-height: 18px; text-align: center; }
.badge.hot { background: var(--amber); color: #fff; }
</style>
