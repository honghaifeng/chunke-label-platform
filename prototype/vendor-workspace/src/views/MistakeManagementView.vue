<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { toast } from '@/composables/toast'
import { vendorApi } from '@/api/vendor'

const publish = ref<'draft' | 'published' | 'all'>('draft')
const validity = ref('全部')
const sortByCer = ref(false)
const items = ref<any[]>([])
const loading = ref(false)

const rows = computed(() => {
  let list = [...items.value]
  if (publish.value === 'published') list = list.filter((i) => i.learned)
  if (publish.value === 'draft') list = list.filter((i) => !i.learned)
  if (sortByCer.value) list.sort((a, b) => (a.score || 0) - (b.score || 0))
  return list
})

async function load() {
  loading.value = true
  try {
    const data = await vendorApi.mistakes({ scope: 'square', role: 'annotator' })
    items.value = data.items
  } catch (e: any) {
    toast(e?.message || '错题加载失败', 'err')
  } finally {
    loading.value = false
  }
}
onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>错题管理</h1>
    </div>

    <div class="panel">
      <div class="filter-bar">
        <div class="pill-tabs">
          <div :class="{ on: publish === 'draft' }" @click="publish = 'draft'">未发布</div>
          <div :class="{ on: publish === 'published' }" @click="publish = 'published'">已发布</div>
          <div :class="{ on: publish === 'all' }" @click="publish = 'all'">全部</div>
        </div>
        <select v-model="validity" class="select" style="width: 120px">
          <option>全部</option><option>有效</option><option>无效</option>
        </select>
        <div class="spacer"></div>
        <button class="btn sm" :class="{ 'btn-active': sortByCer }" @click="sortByCer = !sortByCer">按 CER 排序</button>
      </div>

      <table v-if="rows.length" class="table">
        <thead>
          <tr><th style="width: 150px">任务</th><th style="width: 100px">标注员</th><th style="width: 110px">错误类型</th><th>质检意见</th><th style="width: 80px">得分</th><th style="width: 150px">时间</th></tr>
        </thead>
        <tbody>
          <tr v-for="m in rows" :key="m.id">
            <td>{{ m.taskName || `#${m.taskId}` }}</td>
            <td>{{ m.annotator || '—' }}</td>
            <td><span class="tag red">{{ m.type }}</span></td>
            <td class="desc">{{ m.desc || '—' }}</td>
            <td>{{ m.score || 0 }}</td>
            <td class="muted">{{ m.createdAt }}</td>
          </tr>
        </tbody>
      </table>

      <div v-else class="empty">
        <p class="empty-title">{{ loading ? '加载中…' : '暂无错题数据' }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.filter-bar { display: flex; align-items: center; gap: 8px; padding: 12px 16px; }
.spacer { flex: 1; }
.btn-active { color: var(--primary); border-color: var(--primary-border); background: var(--primary-weak); }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th, .table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--line); }
.table th { background: #f7f8fa; color: var(--ink-3); font-weight: 500; }
.desc { color: var(--ink-2); }
.muted { color: var(--ink-3); }
.tag.red { background: #fef2f2; color: #dc2626; padding: 2px 8px; border-radius: 10px; font-size: 12px; }
.empty { padding: 56px 16px 64px; text-align: center; border-top: 1px solid var(--line); }
.empty-title { font-size: 13px; color: var(--ink-3); margin: 0; }
</style>
