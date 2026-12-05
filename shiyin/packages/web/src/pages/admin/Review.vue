<script setup lang="ts">
/** 任务包审核：跨批次列出待审核的任务包（先提交的在前），试听后通过 / 退回 / 作废；也可以批量通过 */
import { computed, onMounted, ref, watch } from 'vue';
import { get, post } from '../../lib/api';
import { useNow } from '../../lib/now';
import { fmtDateTime, fmtHours, fmtLeft, leftUrgent, pkgName } from '../../lib/types';
import Icon from '../../components/Icon.vue';
import PackageDrawer from '../../components/PackageDrawer.vue';
import Pager from '../../components/Pager.vue';

interface Pkg {
  id: number; seq: number; name: string | null; size: number; status: string; claimedAt: string | null; submittedAt: string | null; deadlineAt: string | null;
  reviewedAt: string | null; returnedCount: number; batchId: number; batchName: string; province: string; city: string; county: string;
  workerId: number | null; workerName: string | null; orgName: string | null; recorded: number; forced: number; durationSec: number;
}

const now = useNow();
const tab = ref<'submitted' | 'claimed' | 'approved'>('submitted');
const batchId = ref('');
const batches = ref<Array<{ id: number; name: string }>>([]);
const list = ref<{ items: Pkg[]; total: number; page: number; size: number } | null>(null);
const page = ref(1);
const counts = ref({ submitted: 0, claimed: 0 });
const picked = ref(new Set<number>());
const drawerId = ref<number | null>(null);
const error = ref('');

async function load() {
  error.value = '';
  try {
    const q = `batchId=${batchId.value}`;
    const [l, s, c] = await Promise.all([
      get<NonNullable<typeof list.value>>(`/api/batches/packages?status=${tab.value}&${q}&page=${page.value}`),
      get<{ total: number }>(`/api/batches/packages?status=submitted&${q}`),
      get<{ total: number }>(`/api/batches/packages?status=claimed&${q}`),
    ]);
    list.value = l;
    counts.value = { submitted: s.total, claimed: c.total };
    picked.value = new Set();
  } catch (err) {
    error.value = (err as Error).message;
  }
}
onMounted(async () => {
  batches.value = await get('/api/batches');
  await load();
});
watch([tab, batchId], () => {
  page.value = 1;
  void load();
});
watch(page, load);

const items = computed(() => list.value?.items ?? []);
/** 列表里排在它后面的下一个待审核包（它已经审完、不在列表里时取第一个） */
function nextOf(id: number) {
  if (tab.value !== 'submitted') return null;
  const i = items.value.findIndex((p) => p.id === id);
  return (i < 0 ? items.value[0] : items.value[i + 1] ?? items.value.find((p) => p.id !== id))?.id ?? null;
}
const allPicked = computed(() => items.value.length > 0 && items.value.every((p) => picked.value.has(p.id)));
function pick(id: number) {
  const s = new Set(picked.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  picked.value = s;
}
async function approvePicked() {
  if (!confirm(`批量通过选中的 ${picked.value.size} 个任务包？建议先抽查试听。`)) return;
  try {
    await post('/api/batches/packages/approve', { ids: [...picked.value] });
    await load();
  } catch (err) {
    error.value = (err as Error).message;
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div><h1>任务包审核</h1><div class="sub">兼职提交任务包后在这里审核。审核通过的录音才计入兼职的实际时长，导出语音包时默认也只导出通过的。</div></div>
    </div>
    <p v-if="error" class="banner bad">{{ error }}</p>

    <div class="panel">
      <div class="tabs">
        <button :class="{ on: tab === 'submitted' }" @click="tab = 'submitted'">待审核 <span class="badge" :class="{ hot: counts.submitted }">{{ counts.submitted }}</span></button>
        <button :class="{ on: tab === 'claimed' }" @click="tab = 'claimed'">录制中 <span class="badge">{{ counts.claimed }}</span></button>
        <button :class="{ on: tab === 'approved' }" @click="tab = 'approved'">已通过</button>
      </div>
      <div class="toolbar">
        <select v-model="batchId" class="input"><option value="">全部批次</option><option v-for="b in batches" :key="b.id" :value="String(b.id)">{{ b.name }}</option></select>
        <span class="grow" />
        <button v-if="tab === 'submitted' && picked.size" class="btn sm primary" @click="approvePicked"><Icon name="check" /> 批量通过（{{ picked.size }}）</button>
        <button class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button>
      </div>
      <div class="table-wrap">
        <table class="grid">
          <thead><tr>
            <th v-if="tab === 'submitted'" style="width: 28px"><input type="checkbox" :checked="allPicked" :disabled="!items.length" @change="picked = new Set(($event.target as HTMLInputElement).checked ? items.map((p) => p.id) : [])" /></th>
            <th>批次</th><th>区县 · 包</th><th>兼职</th><th>句数</th><th>录音时长</th><th>强制提交</th>
            <th>{{ tab === 'claimed' ? '剩余时间' : tab === 'approved' ? '通过时间' : '提交时间' }}</th><th></th>
          </tr></thead>
          <tbody>
            <tr v-for="p in items" :key="p.id" class="clickable" @click="drawerId = p.id">
              <td v-if="tab === 'submitted'" @click.stop><input type="checkbox" :checked="picked.has(p.id)" @change="pick(p.id)" /></td>
              <td class="small">{{ p.batchName }}</td>
              <td>{{ p.city || p.province }} · <b>{{ p.county }}</b> · {{ pkgName(p) }}<span v-if="p.returnedCount" class="tag warn" style="margin-left: 6px">退回过 {{ p.returnedCount }} 次</span></td>
              <td>{{ p.workerName }}<div v-if="p.orgName" class="small muted">{{ p.orgName }}</div></td>
              <td>{{ p.recorded }}/{{ p.size }}</td>
              <td>{{ fmtHours(p.durationSec) }}</td>
              <td :class="p.forced ? 'warn' : 'muted'">{{ p.forced || '—' }}</td>
              <td class="small">
                <span v-if="tab === 'claimed'" :class="leftUrgent(p.deadlineAt, now) ? 'bad' : 'muted'">剩 {{ fmtLeft(p.deadlineAt, now) }}</span>
                <span v-else class="muted">{{ fmtDateTime(tab === 'approved' ? p.reviewedAt : p.submittedAt) }}</span>
              </td>
              <td><button class="btn sm" :class="{ primary: tab === 'submitted' }" @click.stop="drawerId = p.id">{{ tab === 'submitted' ? '审核' : '查看' }}</button></td>
            </tr>
            <tr v-if="list && !items.length"><td colspan="9" class="empty">{{ tab === 'submitted' ? '没有待审核的任务包' : '没有记录' }}</td></tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="list && list.total > list.size" v-model:page="page" :size="list.size" :total="list.total" />
    </div>

    <PackageDrawer v-if="drawerId" :key="drawerId" :pkg-id="drawerId" :next-id="nextOf(drawerId)" @close="drawerId = null" @changed="load" @open="drawerId = $event" />
  </div>
</template>

<style scoped>
.tabs { display: flex; gap: 4px; padding: 0 12px; border-bottom: 1px solid var(--line); }
.tabs button { border: 0; background: none; padding: 12px 10px; font-size: 14px; color: var(--muted); border-bottom: 2px solid transparent; margin-bottom: -1px; }
.tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.badge { display: inline-block; min-width: 18px; padding: 0 6px; border-radius: 9px; background: #f3f4f6; color: var(--muted); font-size: 12px; line-height: 18px; text-align: center; }
.badge.hot { background: var(--amber); color: #fff; }
</style>
