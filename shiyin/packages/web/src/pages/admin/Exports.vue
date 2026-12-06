<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { get, post } from '../../lib/api';
import { fmtHours } from '../../lib/types';
import { toast } from '../../lib/toast';
import { useAsk } from '../../lib/admin/ask';
import { usePoller } from '../../lib/admin/poll';
import Icon from '../../components/Icon.vue';
import ConfirmDialog from '../../components/ConfirmDialog.vue';

interface ExportRow {
  id: number; kind: string; status: 'running' | 'done' | 'failed' | 'voided'; createdAt: string; audioCount: number; voiceSec: number;
  bytes: number; progress: number; error: string | null; createdBy: string; batchId: number | null; batchName: string | null; options: { onlyNew?: boolean; includeForced?: boolean; timing?: string };
}

const rows = ref<ExportRow[]>([]);
/** 有导出在生成时每 1.5 秒刷新一次；出错后退避重试并显示错误，卸载后不再续定时器 */
const { run: load, error } = usePoller(async () => {
  rows.value = await get<ExportRow[]>('/api/exports');
  return rows.value.some((e) => e.status === 'running');
});
onMounted(load);

const { ask, busy: askBusy, open: openAsk, confirm: runAsk, cancel: cancelAsk } = useAsk();
const reason = ref('');
/** 作废一次导出：这批录音回到“未导出”，下次“只导出新增的”会重新带上（编号、文件名不变）。用于甲方退回、文件损坏等 */
function voidExport(e: ExportRow) {
  reason.value = '';
  openAsk({
    title: `作废导出 #${e.id}（${e.audioCount} 条）？`,
    message: '作废后不能再下载，这些录音回到“未导出”，下次导出新增时会重新包含。',
    okText: '作废', danger: true,
    run: async () => {
      const r = await post<{ restored?: number }>(`/api/exports/${e.id}/void`, { reason: reason.value.trim() });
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
      <div><h1>导出记录</h1><div class="sub">各批次导出的语音包。在“需求批次”详情页底部发起导出</div></div>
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
              <td class="small">{{ e.kind === 'batch' ? `${e.options.onlyNew ? '新增' : '全部'}${e.options.includeForced === false ? '，不含强制提交' : ''}${e.options.timing === 'file' ? '，时间戳覆盖整个文件' : ''}` : '' }}</td>
              <td>{{ e.audioCount }}</td>
              <td>{{ fmtHours(e.voiceSec) }}</td>
              <td>{{ e.bytes ? mb(e.bytes) : '' }}</td>
              <td><span class="tag" :class="STATUS[e.status][1]">{{ STATUS[e.status][0] }}<template v-if="e.status === 'running'"> {{ Math.round(e.progress * 100) }}%</template></span><div v-if="e.error" class="bad small">{{ e.error }}</div></td>
              <td class="small muted">{{ new Date(e.createdAt).toLocaleString('zh-CN', { hour12: false }) }}</td>
              <td class="small">{{ e.createdBy }}</td>
              <td>
                <div class="row">
                  <a v-if="e.status === 'done'" class="btn sm primary" :href="`/api/exports/${e.id}/download`"><Icon name="download" /> 下载</a>
                  <button v-if="e.status === 'done'" class="btn sm danger" @click="voidExport(e)">作废</button>
                </div>
              </td>
            </tr>
            <tr v-if="!rows.length"><td colspan="10" class="empty">还没有导出过</td></tr>
          </tbody>
        </table>
      </div>
    </div>
    <ConfirmDialog v-if="ask" :title="ask.title" :message="ask.message" :ok-text="ask.okText" :danger="ask.danger" :busy="askBusy" @confirm="runAsk" @cancel="cancelAsk">
      <input v-model="reason" class="input" maxlength="200" placeholder="作废原因（选填），如：甲方退回、文件损坏" autofocus />
    </ConfirmDialog>
  </div>
</template>
