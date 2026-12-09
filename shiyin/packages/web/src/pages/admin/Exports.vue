<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { get, post } from '../../lib/api';
import { fmtHours } from '../../lib/types';
import { toast } from '../../lib/toast';
import { useAsk } from '../../lib/admin/ask';
import { usePoller } from '../../lib/admin/poll';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';

interface ExportRow {
  id: number; kind: string; status: 'running' | 'done' | 'failed' | 'voided'; createdAt: string; audioCount: number; voiceSec: number;
  bytes: number; progress: number; error: string | null; createdBy: string; batchId: number | null; batchName: string | null; options: { onlyNew?: boolean; includeForced?: boolean; timing?: string; dsDate?: string };
  regionIds: number[]; purgedAt: string | null; expiresAt: string | null;
  ossStatus: 'running' | 'done' | 'failed' | null; ossPrefix: string | null;
}
interface Day { date: string; exports: number; audio: number; segmentSec: number; counties: string[]; batches: string[]; dsDates: string[]; ids: number[] }

const rows = ref<ExportRow[]>([]);
/** 有导出在生成时每 1.5 秒刷新一次；出错后退避重试并显示错误，卸载后不再续定时器 */
const { run: load, error } = usePoller(async () => {
  rows.value = await get<ExportRow[]>('/api/exports');
  return rows.value.some((e) => e.status === 'running');
});
onMounted(load);

// ---------- 交付日报：当日可交付量级 = 当日导出的标注段总时长（所有 segment duration 之和），不用文件时长 ----------
const bjDay = (offset = 0) => new Date(Date.now() + 8 * 3600_000 - offset * 86400_000).toISOString().slice(0, 10);
const daily = reactive({ from: bjDay(29), to: bjDay(0) });
const days = ref<Day[]>([]);
const dailyTotal = ref(0);
const dailyError = ref('');
async function loadDaily() {
  dailyError.value = '';
  try {
    const r = await get<{ days: Day[]; totalSec: number }>(`/api/exports/daily?from=${daily.from}&to=${daily.to}`);
    days.value = r.days;
    dailyTotal.value = r.totalSec;
  } catch (err) {
    dailyError.value = (err as Error).message;
  }
}
onMounted(loadDaily);
const hours3 = (s: number) => (s / 3600).toFixed(3);
/** 一天的日报文字，复制到群里 */
function dayText(d: Day) {
  return `${d.date} 当日可交付量级：${hours3(d.segmentSec)} 小时（${d.segmentSec.toFixed(3)} 秒，标注段 duration 之和），${d.audio} 条；区县：${d.counties.join('、')}；数据：${d.dsDates.join('、')}`;
}
async function copyDay(d: Day) {
  try {
    await navigator.clipboard.writeText(dayText(d));
    toast('已复制');
  } catch {
    toast('复制失败，请手动选择文字复制', 'bad');
  }
}

const { ask, busy: askBusy, open: openAsk, confirm: runAsk, cancel: cancelAsk } = useAsk();
const reason = ref('');
/** 作废一次导出：这批录音回到“未导出”，下次“只导出新增的”会重新带上（编号、文件名不变）。用于甲方退回、文件损坏等 */
function voidExport(e: ExportRow) {
  reason.value = '';
  openAsk({
    title: `作废导出 #${e.id}（${e.audioCount} 条）？`,
    message: '作废后文件立即删除、不能再下载，这些录音回到“未导出”，下次导出新增时会重新包含；交付日报不再计入这次导出。'
      + (e.ossStatus ? `\n\n注意：这个包已经${e.ossStatus === 'done' ? '' : '部分'}上传到甲方 OSS（${e.ossPrefix ?? ''}），作废不会删除 OSS 上的文件，需要时请联系甲方或在 OSS 上处理。` : ''),
    okText: '作废', danger: true,
    run: async () => {
      const r = await post<{ restored?: number }>(`/api/exports/${e.id}/void`, { reason: reason.value.trim() });
      void loadDaily();
      toast(r.restored
        ? `导出 #${e.id} 已作废，${r.restored} 条录音回到“未导出”，可以在批次详情里按“只导出新增”重新导出`
        : `导出 #${e.id} 已作废（其中的录音还在别的有效导出里，仍算已导出）`, 'ok', 5000);
      await load();
    },
  });
}

const mb = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const STATUS = { running: ['生成中', 'blue'], done: ['已完成', 'ok'], failed: ['失败', 'bad'], voided: ['已作废', ''] } as const;
</script>

<template>
  <div>
    <div class="page-head">
      <div><h1>导出记录</h1><div class="sub">各批次导出的语音包。在“需求批次”详情页底部发起导出。导出文件生成后保留 7 天自动删除（释放磁盘），记录保留；作废的立即删除</div></div>
      <button class="btn sm" @click="load"><Icon name="refresh" /> 刷新</button>
    </div>
    <p v-if="error" class="banner bad">加载失败：{{ error }}</p>
    <div class="panel">
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th>编号</th><th>批次</th><th>范围</th><th>条数</th><th title="有效发声时长，不含首尾静音；音频文件总长会略长">有效发声时长</th><th>大小</th><th>状态</th><th>时间</th><th>操作人</th><th></th></tr></thead>
          <tbody>
            <tr v-for="e in rows" :key="e.id">
              <td>#{{ e.id }}</td>
              <td><RouterLink v-if="e.batchId" :to="`/admin/batches/${e.batchId}`">{{ e.batchName }}</RouterLink><span v-else class="muted">交付包</span></td>
              <td class="small">{{ e.kind === 'batch' ? `${e.options.onlyNew ? '新增' : '全部'}${e.options.includeForced === false ? '，不含强制提交' : ''}${e.options.dsDate ? `，ds_${e.options.dsDate}` : ''}` : '' }}</td>
              <td>{{ e.audioCount }}</td>
              <td>{{ fmtHours(e.voiceSec) }}</td>
              <td>{{ e.bytes ? mb(e.bytes) : '' }}</td>
              <td><span class="tag" :class="STATUS[e.status][1]">{{ STATUS[e.status][0] }}<template v-if="e.status === 'running'"> {{ Math.round(e.progress * 100) }}%</template></span><div v-if="e.error" class="bad small">{{ e.error }}</div></td>
              <td class="small muted">{{ new Date(e.createdAt).toLocaleString('zh-CN', { hour12: false }) }}<div v-if="e.expiresAt">{{ new Date(e.expiresAt).toLocaleString('zh-CN', { hour12: false }) }} 自动删除</div></td>
              <td class="small">{{ e.createdBy }}</td>
              <td>
                <div class="row">
                  <a v-if="e.status === 'done' && !e.purgedAt" class="btn sm primary" :href="`/api/exports/${e.id}/download`"><Icon name="download" /> 下载</a>
                  <span v-if="e.purgedAt" class="small muted" title="需要时在批次详情里重新导出（不勾“只导出新增”）">文件已清理</span>
                  <button v-if="e.status === 'done' && e.ossStatus !== 'running'" class="btn sm danger" @click="voidExport(e)">作废</button>
                </div>
              </td>
            </tr>
            <tr v-if="!rows.length"><td colspan="10" class="empty">还没有导出过</td></tr>
          </tbody>
        </table>
      </div>
    </div>
    <div class="panel" style="margin-top: 16px">
      <div class="panel-head row between">
        <b>交付日报</b>
        <div class="row small">
          <input v-model="daily.from" type="date" class="input" /> 至 <input v-model="daily.to" type="date" class="input" />
          <button class="btn sm" @click="loadDaily">查询</button>
        </div>
      </div>
      <div class="panel-body">
        <p class="small muted" style="margin-top: 0">甲方口径：当日可交付量级 = 当日实际交付数据的<b>标注段总时长</b>（metadata 里所有 segment 的 duration 之和），不用文件时长。按导出完成时间（北京时间）分日；作废的导出不算；当天没有导出就没有这一天。</p>
        <p v-if="dailyError" class="banner bad small">{{ dailyError }}</p>
        <div class="table-wrap">
          <table class="grid">
            <thead><tr><th>日期</th><th>可交付量级（小时）</th><th>标注段总时长（秒）</th><th>条数</th><th>导出次数</th><th>区县</th><th>数据文件</th><th></th></tr></thead>
            <tbody>
              <tr v-for="d in days" :key="d.date">
                <td>{{ d.date }}</td>
                <td><b>{{ hours3(d.segmentSec) }}</b></td>
                <td>{{ d.segmentSec.toFixed(3) }}</td>
                <td>{{ d.audio }}</td>
                <td class="small">{{ d.exports }}（{{ d.ids.map((i) => '#' + i).join(' ') }}）</td>
                <td class="small">{{ d.counties.join('、') }}</td>
                <td class="small mono">{{ d.dsDates.join(' ') }}</td>
                <td><button class="btn sm" @click="copyDay(d)">复制日报</button></td>
              </tr>
              <tr v-if="!days.length"><td colspan="8" class="empty">这段时间没有交付</td></tr>
              <tr v-else><td><b>合计</b></td><td><b>{{ hours3(dailyTotal) }}</b></td><td>{{ dailyTotal.toFixed(3) }}</td><td colspan="5" /></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk">
      <input v-model="reason" class="input" maxlength="200" placeholder="作废原因（选填），如：甲方退回、文件损坏" autofocus />
    </ConfirmDialog>
  </div>
</template>
