<script setup lang="ts">
/** 兼职详情（兼职人员页点名字打开）：基本信息、任务包、每天录音、甲方退回、变动记录 */
import { computed, ref, watch } from 'vue';
import { get } from '../lib/api';
import { fmtDateTime, fmtHours, GENDER_LABEL, PACKAGE_STATUS, pkgName, UNPUBLISHED } from '../lib/types';
import { errMsg } from '../lib/admin/run';
import Icon from './Icon.vue';

export interface DrawerWorker {
  id: number; displayName: string; phone: string; gender: string; age: number; occupation?: string | null; active: boolean; canReview: boolean; createdAt: string;
  homeProvince: string; homeCity: string; homeCounty: string; orgName: string | null;
  settledSec: number; reviewSec: number; activeSec: number; approvedPackages: number; reviewPackages: number; activePackages: number;
  expiredPackages: number; forced: number; formalUsedSec: number; formalCapSec: number; clientRejected: number; clientRejectedSec: number; lastRecordedAt: string | null;
}
type Row = Record<string, any>;

const props = defineProps<{ worker: DrawerWorker }>();
const emit = defineEmits<{ close: []; edit: [] }>();

const tab = ref<'packages' | 'days' | 'rejections' | 'changes'>('packages');
const detail = ref<{ packages: Row[]; days: Row[]; rejections: Row[] } | null>(null);
const changes = ref<Row[] | null>(null);
const error = ref('');

const day = (d: Date | string | number) => new Date(new Date(d).getTime() + 8 * 3600_000).toISOString().slice(0, 10);
async function load() {
  detail.value = null;
  changes.value = null;
  error.value = '';
  const w = props.worker;
  try {
    const q = new URLSearchParams({ from: day(w.createdAt), to: day(Date.now()) });
    [detail.value, changes.value] = await Promise.all([get<{ packages: Row[]; days: Row[]; rejections: Row[] }>(`/api/stats/worker/${w.id}?${q}`), get<Row[]>(`/api/workers/${w.id}/changes`)]);
  } catch (err) {
    error.value = errMsg(err);
  }
}
watch(() => props.worker.id, load, { immediate: true });
defineExpose({ load });

const home = computed(() => {
  const w = props.worker;
  return w.homeCounty ? `${w.homeProvince}${w.homeCity && w.homeCity !== w.homeProvince ? w.homeCity : ''}${w.homeCounty}` : '—';
});
const pkgStatus = (p: Row) => (p.status === 'open' && !p.published ? UNPUBLISHED : PACKAGE_STATUS[p.status] ?? { label: p.status, tone: 'st' });
const KIND: Record<string, string> = { join: '注册', org: '调组织', active: '账号', info: '改信息', home: '改家乡', review: '审核权限' };
const daysDesc = computed(() => [...(detail.value?.days ?? [])].reverse());
</script>

<template>
  <div class="drawer-mask" @click="emit('close')" />
  <aside class="drawer">
    <div class="drawer-head">
      <b style="font-size: 16px">{{ worker.displayName }}
        <span v-if="!worker.active" class="tag bad">已停用</span>
        <span v-if="worker.canReview" class="tag blue">审核员</span>
        <span class="muted small"> · {{ worker.orgName ?? '未分组' }}</span>
      </b>
      <div class="row">
        <button class="btn sm" @click="emit('edit')"><Icon name="edit" :size="12" /> 编辑信息</button>
        <button class="btn sm" @click="emit('close')"><Icon name="x" /></button>
      </div>
    </div>
    <div class="drawer-body">
      <div class="info">
        <div><span>手机号</span><b class="mono">{{ worker.phone }}</b></div>
        <div><span>性别 / 年龄</span>{{ GENDER_LABEL[worker.gender] ?? '—' }} · {{ worker.age ? `${worker.age} 岁` : '—' }}</div>
        <div><span>职业</span>{{ worker.occupation || '—' }}</div>
        <div><span>家乡</span>{{ home }}</div>
        <div><span>注册</span>{{ fmtDateTime(worker.createdAt) }}</div>
        <div><span>最近录音</span>{{ fmtDateTime(worker.lastRecordedAt) }}</div>
      </div>
      <div class="kpis small-kpis">
        <div class="kpi"><div class="l">实际时长</div><div class="v ok">{{ fmtHours(worker.settledSec) }}</div><div class="s">通过 {{ worker.approvedPackages }} 个包</div></div>
        <div class="kpi"><div class="l">待审核 / 录制中</div><div class="v">{{ fmtHours(worker.reviewSec) }}</div><div class="s">录制中 {{ fmtHours(worker.activeSec) }} · {{ worker.activePackages }} 个包</div></div>
        <div class="kpi"><div class="l">正式额度</div><div class="v">{{ fmtHours(worker.formalUsedSec) }}</div><div class="s">上限 {{ fmtHours(worker.formalCapSec) }}</div></div>
        <div class="kpi"><div class="l">超时 / 强制 / 甲方退回</div><div class="v">{{ worker.expiredPackages }} / {{ worker.forced }} / {{ worker.clientRejected }}</div><div class="s">退回扣 {{ fmtHours(worker.clientRejectedSec) }}</div></div>
      </div>
      <div class="tabs sub-tabs">
        <button :class="{ on: tab === 'packages' }" @click="tab = 'packages'">任务包（{{ detail?.packages.length ?? '…' }}）</button>
        <button :class="{ on: tab === 'days' }" @click="tab = 'days'">每天录音</button>
        <button :class="{ on: tab === 'rejections' }" @click="tab = 'rejections'">甲方退回（{{ detail?.rejections.length ?? '…' }}）</button>
        <button :class="{ on: tab === 'changes' }" @click="tab = 'changes'">变动记录（{{ changes?.length ?? '…' }}）</button>
      </div>
      <p v-if="error" class="banner bad">{{ error }}</p>
      <p v-else-if="!detail || !changes" class="muted">加载中…</p>
      <template v-else>
        <table v-if="tab === 'packages'" class="grid">
          <thead><tr><th>批次</th><th>区县 · 包</th><th>状态</th><th>录音</th><th>时长</th><th>打回过</th><th>领取</th><th /></tr></thead>
          <tbody>
            <tr v-for="p in detail.packages" :key="p.id">
              <td class="small">{{ p.batchName }}</td>
              <td>{{ p.city || p.province }} · {{ p.county }} · {{ pkgName(p as any) }}</td>
              <td><span class="tag st" :class="pkgStatus(p).tone">{{ pkgStatus(p).label }}</span></td>
              <td>{{ p.recordings }}/{{ p.size }}</td>
              <td>{{ fmtHours(p.durationSec) }}<div v-if="p.approvedSec" class="small ok">通过 {{ fmtHours(p.approvedSec) }}</div></td>
              <td>{{ p.returnedCount ? `${p.returnedCount} 次` : '—' }}</td>
              <td class="small muted">{{ fmtDateTime(p.claimedAt) }}</td>
              <td><RouterLink :to="`/admin/review/${p.id}`">打开</RouterLink></td>
            </tr>
            <tr v-if="!detail.packages.length"><td colspan="8" class="muted">还没领过任务包</td></tr>
          </tbody>
        </table>
        <table v-else-if="tab === 'days'" class="grid">
          <thead><tr><th>日期</th><th>录音条数</th><th>时长（待审 + 已通过）</th></tr></thead>
          <tbody>
            <tr v-for="d in daysDesc" :key="d.day"><td>{{ d.day }}</td><td>{{ d.n }}</td><td>{{ fmtHours(d.sec) }}</td></tr>
            <tr v-if="!daysDesc.length"><td colspan="3" class="muted">还没有录音</td></tr>
          </tbody>
        </table>
        <table v-else-if="tab === 'rejections'" class="grid">
          <thead><tr><th>时间</th><th>批次</th><th>音频编号</th><th>方言文本</th><th>时长</th><th>原因</th></tr></thead>
          <tbody>
            <tr v-for="(r, i) in detail.rejections" :key="i">
              <td class="small">{{ fmtDateTime(r.createdAt) }}</td><td class="small">{{ r.batchName }}</td><td class="mono small">{{ r.audioId }}</td>
              <td>{{ r.text }}</td><td>{{ Number(r.durationSec).toFixed(1) }} 秒</td><td class="small">{{ r.reason }}</td>
            </tr>
            <tr v-if="!detail.rejections.length"><td colspan="6" class="muted">没有被甲方退回过</td></tr>
          </tbody>
        </table>
        <table v-else class="grid">
          <thead><tr><th>时间</th><th>类型</th><th>内容</th><th>操作人</th></tr></thead>
          <tbody>
            <tr v-for="c in changes" :key="c.id">
              <td class="small nowrap">{{ fmtDateTime(c.createdAt) }}</td><td><span class="tag">{{ KIND[c.kind] ?? c.kind }}</span></td><td>{{ c.summary }}</td><td class="small">{{ c.byName ?? '—' }}</td>
            </tr>
            <tr v-if="!changes.length"><td colspan="4" class="muted">没有记录（这个功能上线前的变动没有记录）</td></tr>
          </tbody>
        </table>
      </template>
    </div>
  </aside>
</template>

<style scoped>
.info { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 16px; margin-bottom: 12px; font-size: 13px; }
.info span { color: var(--muted); margin-right: 6px; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
.kpi { border: 1px solid var(--line); border-radius: var(--radius-lg); padding: 10px 14px; min-width: 0; }
.kpi .l { font-size: 13px; color: var(--muted); }
.kpi .v { font-size: 20px; font-weight: 600; margin-top: 4px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.kpi .v.ok { color: var(--green); }
.kpi .s { font-size: 12px; color: var(--muted); margin-top: 4px; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin: 4px 0 10px; }
.tabs button { border: 0; background: none; padding: 10px 12px; font-size: 14px; color: var(--muted); border-bottom: 2px solid transparent; margin-bottom: -1px; }
.tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
</style>
