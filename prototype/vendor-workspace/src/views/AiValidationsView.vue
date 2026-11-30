<script setup lang="ts">
import { onMounted, ref } from 'vue'
import Modal from '@/components/Modal.vue'
import Icon from '@/components/Icon.vue'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'

const status = ref('')
const items = ref<any[]>([])
const loading = ref(false)
const running = ref(false)
const detail = ref<any>(null)

async function load() {
  loading.value = true
  try {
    const resp = await vendorApi.aiValidations({ status: status.value })
    items.value = resp.items
  } catch (e) {
    toast((e as Error).message || 'AI 质检结果加载失败', 'err')
  } finally {
    loading.value = false
  }
}

onMounted(load)

async function runBatch() {
  running.value = true
  try {
    const resp = await vendorApi.aiValidateBatch()
    toast(resp.count
      ? `已完成 ${resp.count} 条：通过 ${resp.passed} / 不通过 ${resp.failed}`
      : '没有可质检的已提交任务', resp.count ? 'ok' : 'info')
    await load()
  } catch (e) {
    toast((e as Error).message || 'AI 质检失败', 'err')
  } finally {
    running.value = false
  }
}

function statusClass(s: string) {
  return s === '通过' ? 'green' : 'red'
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>AI 质检结果</h1>
      <span class="sub">由系统自动执行的标注结果质检（规则引擎，可选大模型复核）</span>
      <div class="spacer"></div>
      <button class="btn primary" :disabled="running" @click="runBatch">
        <Icon name="sparkle" :size="13" color="#fff" />{{ running ? '质检中…' : '运行 AI 质检' }}
      </button>
    </div>

    <div class="panel">
      <div class="filter-bar">
        <span class="fl">综合状态</span>
        <select v-model="status" class="select" style="width: 130px" @change="load">
          <option value="">全部</option>
          <option value="passed">通过</option>
          <option value="failed">不通过</option>
        </select>
        <div class="spacer"></div>
        <span class="muted small">共 {{ items.length }} 条</span>
      </div>

      <table v-if="items.length" class="table">
        <thead>
          <tr>
            <th>任务</th><th>语种</th><th>综合状态</th><th>问题数</th><th>AI 判定</th>
            <th>标注文本</th><th>质检时间</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in items" :key="r.id">
            <td class="task-cell" :title="r.task">{{ r.task }}</td>
            <td class="muted">{{ r.lang }}</td>
            <td><span class="tag" :class="statusClass(r.status)">{{ r.status }}</span></td>
            <td class="mono">{{ r.issueCount }}</td>
            <td class="muted ell" :title="r.judgment">{{ r.judgment }}</td>
            <td class="muted ell" :title="r.text">{{ r.text }}</td>
            <td class="muted">{{ r.createdAt }}</td>
            <td><button class="btn link" @click="detail = r">详情</button></td>
          </tr>
        </tbody>
      </table>

      <div v-else class="empty">
        <p class="empty-title">{{ loading ? '加载中…' : '暂无符合条件的质检记录' }}</p>
        <p class="empty-sub">点击右上角「运行 AI 质检」，对已提交的标注跑一遍规则质检。</p>
      </div>
    </div>

    <Modal v-if="detail" title="AI 质检详情" wide @close="detail = null">
      <div class="d-row"><span class="d-label">任务</span><span>{{ detail.task }}</span></div>
      <div class="d-row"><span class="d-label">结论</span>
        <span class="tag" :class="statusClass(detail.status)">{{ detail.status }}</span>
        <span class="muted" style="margin-left: 8px">引擎：{{ detail.engine }}</span>
      </div>
      <div class="d-row"><span class="d-label">问题</span>
        <span v-if="!detail.issues.length">未发现问题</span>
        <ul v-else class="d-issues">
          <li v-for="(i, idx) in detail.issues" :key="idx">{{ i.label }} × {{ i.count }}</li>
        </ul>
      </div>
      <div class="d-row"><span class="d-label">标注文本</span>
        <div class="d-text">{{ detail.text || '（空）' }}</div>
      </div>
      <template #foot>
        <button class="btn" @click="detail = null">关闭</button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.filter-bar { display: flex; align-items: center; gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.spacer { flex: 1; }
.small { font-size: 12px; }
.fl { font-size: 12px; color: var(--ink-2); }
.task-cell { max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-1); }
.ell { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { padding: 36px 16px 44px; text-align: center; }
.empty-title { font-size: 13px; color: var(--ink-2); margin: 0 0 4px; }
.empty-sub { font-size: 12px; color: var(--ink-3); margin: 0; }
.d-row { display: flex; gap: 10px; font-size: 13px; margin-bottom: 10px; }
.d-label { flex: 0 0 68px; color: var(--ink-3); font-size: 12px; }
.d-issues { margin: 0; padding-left: 18px; }
.d-text { white-space: pre-wrap; line-height: 1.6; max-height: 260px; overflow: auto; }
</style>
