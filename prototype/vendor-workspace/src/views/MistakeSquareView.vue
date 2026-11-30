<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { toast } from '@/composables/toast'
import { vendorApi } from '@/api/vendor'

const route = useRoute()
const tab = ref<'all' | 'annotator' | 'reviewer'>('all')
const items = ref<any[]>([])
const byType = ref<any[]>([])
const loading = ref(false)

const filtered = computed(() => {
  if (tab.value === 'annotator') return items.value.filter((i) => i.annotator)
  if (tab.value === 'reviewer') return items.value.filter((i) => i.reviewer)
  return items.value
})

async function load() {
  loading.value = true
  try {
    const data = await vendorApi.mistakes({
      scope: 'square',
      role: tab.value === 'reviewer' ? 'reviewer' : 'annotator',
      projectId: Number(route.params.pid) || 0
    })
    items.value = data.items
    byType.value = data.byType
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
      <h1>错题广场</h1>
      <span class="sub">来自质检驳回的错题，按错误类型聚合展示</span>
    </div>

    <div class="tabs">
      <button :class="{ on: tab === 'all' }" @click="tab = 'all'; load()">全部</button>
      <button :class="{ on: tab === 'annotator' }" @click="tab = 'annotator'; load()">标注员错题</button>
      <button :class="{ on: tab === 'reviewer' }" @click="tab = 'reviewer'; load()">质检员错题</button>
    </div>

    <div v-if="byType.length" class="chips">
      <span v-for="t in byType" :key="t.type" class="chip">{{ t.type }} · {{ t.count }}</span>
    </div>

    <div v-if="filtered.length" class="card">
      <table class="table">
        <thead>
          <tr><th style="width: 140px">任务</th><th style="width: 90px">标注员</th><th style="width: 90px">质检员</th><th style="width: 100px">错误类型</th><th>说明</th><th style="width: 150px">时间</th></tr>
        </thead>
        <tbody>
          <tr v-for="m in filtered" :key="m.id">
            <td>{{ m.taskName || `#${m.taskId}` }}</td>
            <td>{{ m.annotator || '—' }}</td>
            <td>{{ m.reviewer || '—' }}</td>
            <td><span class="tag red">{{ m.type }}</span></td>
            <td class="desc">{{ m.desc || '—' }}</td>
            <td class="muted">{{ m.createdAt }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-else class="empty-card">
      <span class="glyph"><Icon name="mailOpen" :size="20" color="#3b82f6" /></span>
      <p>{{ loading ? '加载中…' : '暂无已发布的错题' }}</p>
    </div>
  </div>
</template>

<style scoped>
.page { padding: 8px; }
.page-head { margin: 0; padding: 16px 32px; background: transparent; border-bottom: none; position: static; }
.page-head h1 { margin: 0; }
.tabs {
  display: inline-flex; align-items: stretch; margin: 25px 0; background: #fff;
  border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;
}
.tabs button {
  height: 32px; padding: 0 16px; border: none; background: #fff; color: #374151;
  font-size: 14px; font-weight: 500; font-family: inherit; cursor: pointer;
}
.tabs button.on { background: #eff6ff; color: #3b82f6; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.chip { padding: 4px 10px; border-radius: 12px; background: #eff6ff; color: #3b82f6; font-size: 12px; }
.card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8.4px; overflow: hidden; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th, .table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid #f1f3f5; }
.table th { background: #f7f8fa; color: #4e5969; font-weight: 500; }
.desc { color: #4e5969; }
.muted { color: #9aa1ac; }
.tag.red { background: #fef2f2; color: #dc2626; padding: 2px 8px; border-radius: 10px; font-size: 12px; }
.empty-card {
  height: 210px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
  padding: 64px 0; background: #fff; border: 1px solid #e5e7eb; border-radius: 8.4px;
}
.empty-card .glyph {
  width: 40px; height: 40px; border-radius: 50%; background: #eff6ff;
  display: grid; place-items: center;
}
.empty-card p { margin: 0; font-size: 14px; font-weight: 500; color: #374151; }
</style>
