<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { toast } from '@/composables/toast'
import { vendorApi } from '@/api/vendor'

const route = useRoute()
const role = ref<'annotator' | 'reviewer'>('annotator')
const start = ref('')
const end = ref('')
const items = ref<any[]>([])
const loading = ref(false)

const countText = computed(() => `显示 ${items.value.length ? 1 : 0}-${items.value.length} 条，共 ${items.value.length} 条`)

async function load() {
  loading.value = true
  try {
    const data = await vendorApi.mistakes({
      scope: 'mine',
      role: role.value,
      projectId: Number(route.params.pid) || 0
    })
    items.value = data.items
  } catch (e: any) {
    toast(e?.message || '错题加载失败', 'err')
  } finally {
    loading.value = false
  }
}
async function toggle(m: any) {
  try {
    const res = await vendorApi.learnMistake(m.id, !m.learned)
    m.learned = res.learned !== false
    m.status = m.learned ? '已学习' : '待学习'
  } catch (e: any) {
    toast(e?.message || '更新失败', 'err')
  }
}
function switchRole(r: 'annotator' | 'reviewer') {
  role.value = r
  load()
}
onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>我的错题集</h1>
      <span class="sub">自动归集你在标注 / 质检环节与最终采纳版本不一致的样本，方便复盘提升</span>
    </div>

    <div class="mm-seg">
      <button :class="{ on: role === 'annotator' }" @click="switchRole('annotator')">标注员视角</button>
      <button :class="{ on: role === 'reviewer' }" @click="switchRole('reviewer')">质检员视角</button>
    </div>

    <div class="query-row">
      <div class="date-group">
        <span class="fl">日期</span>
        <div class="date-box">
          <input v-model="start" readonly placeholder="不限" />
          <Icon name="calendar" :size="14" color="#6b7280" />
        </div>
        <span class="dash">—</span>
        <div class="date-box">
          <input v-model="end" readonly placeholder="不限" />
          <Icon name="calendar" :size="14" color="#6b7280" />
        </div>
      </div>
      <button class="query-btn" @click="load"><Icon name="search" :size="14" color="#fff" />查询</button>
      <span class="count-text">{{ countText }}</span>
    </div>

    <div v-if="items.length" class="card">
      <table class="table">
        <thead>
          <tr><th style="width: 150px">任务</th><th style="width: 100px">错误类型</th><th>质检意见</th><th style="width: 150px">时间</th><th style="width: 110px">状态</th></tr>
        </thead>
        <tbody>
          <tr v-for="m in items" :key="m.id">
            <td>{{ m.taskName || `#${m.taskId}` }}</td>
            <td><span class="tag red">{{ m.type }}</span></td>
            <td class="desc">{{ m.desc || '—' }}</td>
            <td class="muted">{{ m.createdAt }}</td>
            <td>
              <button class="link" @click="toggle(m)">{{ m.learned ? '已学习 · 撤销' : '标记已学习' }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-else class="empty-card">
      <div class="empty-icon"><Icon name="mailOpen" :size="24" color="#6b7280" /></div>
      <div class="empty-title">{{ loading ? '加载中…' : '暂无错题' }}</div>
      <div class="empty-desc">当任务被采纳的最终文本与你提交的版本不一致时，会在这里自动归集</div>
    </div>
  </div>
</template>

<style scoped>
.page { padding: 0 8px 24px; }
.page-head { margin: -24px -32px 0; padding: 16px 32px; background: transparent; border-bottom: none; position: static; }

.mm-seg {
  display: inline-flex; align-items: center; gap: 2px; margin: 32px 0 20px;
  padding: 4px; background: #f3f4f6; border-radius: 6px;
}
.mm-seg button {
  height: 32px; padding: 0 12px; border: none; border-radius: 4.8px; background: transparent;
  font-family: inherit; font-size: 14px; font-weight: 500; color: #6b7280; cursor: pointer;
}
.mm-seg button.on { background: #f9fafb; color: #111827; }

.query-row { display: flex; align-items: center; gap: 12px; margin-bottom: 20px; }
.date-group { display: flex; align-items: center; gap: 8px; }
.fl { font-size: 12px; color: #6b7280; }
.date-box {
  display: flex; align-items: center; gap: 6px; width: 200px; height: 36px; padding: 4px 10px;
  border: 1px solid #e5e7eb; border-radius: 6px; background: #fff;
}
.date-box input {
  flex: 1; min-width: 0; border: none; outline: none; background: transparent;
  font-family: inherit; font-size: 14px; color: #111827;
}
.dash { font-size: 16px; color: #6b7280; }
.query-btn {
  display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 10px;
  border: none; border-radius: 6px; background: #3b82f6; color: #fff;
  font-family: inherit; font-size: 14px; font-weight: 500; cursor: pointer;
}
.count-text { margin-left: auto; font-size: 14px; color: #6b7280; }

.card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8.4px; overflow: hidden; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th, .table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid #f1f3f5; }
.table th { background: #f7f8fa; color: #4e5969; font-weight: 500; }
.desc { color: #4e5969; }
.muted { color: #9aa1ac; }
.tag.red { background: #fef2f2; color: #dc2626; padding: 2px 8px; border-radius: 10px; font-size: 12px; }
.link { border: none; background: none; color: #3b82f6; font-size: 12px; cursor: pointer; padding: 0; }

.empty-card {
  height: 238px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
  padding: 64px 0; background: #fff; border: 1px solid #e5e7eb; border-radius: 8.4px;
}
.empty-icon { width: 48px; height: 48px; border-radius: 50%; background: #f3f4f6; display: grid; place-items: center; }
.empty-title { font-size: 14px; font-weight: 500; color: #111827; }
.empty-desc { font-size: 12px; color: #6b7280; }
</style>
