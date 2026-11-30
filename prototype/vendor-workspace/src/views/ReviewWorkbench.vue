<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { vendorApi } from '@/api/vendor'
import { loadQcQueue } from '@/api/sync'
import { toast } from '@/composables/toast'

const route = useRoute()
const router = useRouter()
const pid = computed(() => Number(route.params.pid))
const rows = ref<any[]>([])
const keyword = ref('')
const loading = ref(false)

const list = computed(() =>
  rows.value.filter((t) => !keyword.value || String(t.id).includes(keyword.value.trim()))
)

async function refresh() {
  loading.value = true
  try {
    rows.value = await loadQcQueue(pid.value)
  } catch (e) {
    toast((e as Error).message || '质检队列加载失败', 'err')
  } finally {
    loading.value = false
  }
}

function open(tid: number) {
  router.push(`/vendor/project/${pid.value}/long-audio-review/${tid}`)
}

onMounted(refresh)
</script>

<template>
  <div class="page wb">
    <div class="page-head">
      <h1><Icon name="shield" :size="22" color="#10b981" />长音频质检工作台</h1>
      <span class="sub">从待质检池点「开始质检」认领任务；认领后归属于你，草稿实时保存，下次进入可继续。</span>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="refresh"><Icon name="refresh" :size="13" />刷新</button>
      </div>
    </div>

    <div class="wb-title">待质检任务池 <span class="wb-count">{{ list.length }}</span></div>
    <div class="rv-search-row">
      <div class="rv-search">
        <Icon name="search" :size="14" color="#8a919f" />
        <input v-model="keyword" placeholder="输入任务 ID 搜索" />
      </div>
      <button class="btn primary" @click="refresh">搜索</button>
    </div>

    <div v-if="!list.length" class="rv-empty">
      <Icon name="mailOpen" :size="24" color="#9ca3af" />
      <span>暂无待质检任务</span>
    </div>
    <div v-else class="rv-list">
      <div v-for="t in list" :key="t.id" class="rv-row" @click="open(t.id)">
        <span class="mono">#{{ t.id }}</span>
        <span class="rv-name">{{ t.name || '未命名任务' }}</span>
        <span class="tag gray">{{ t.segmentTotal || 0 }} 段</span>
        <span class="muted">标注员 {{ t.assignee?.name || '—' }}</span>
        <span class="rv-go">开始质检 →</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page { max-width: 896px; margin: -24px auto 0; padding: 16px; }
.page-head { margin: 0 0 15px; padding: 0; background: transparent; border-bottom: none; position: relative; display: block; }
.page-head h1 { display: flex; align-items: center; gap: 8px; width: auto; font-size: 18px; }
.page-head .sub { display: block; font-size: 12px; margin-top: 16px; }
.page-head .head-actions { position: absolute; right: 0; top: 0; display: flex; gap: 8px; }
.page-head .head-actions .btn { height: 28px; padding: 0 10px; border-radius: 4.8px; font-size: 12.8px; }
.wb-title { font-size: 14px; font-weight: 500; color: #111827; margin: 0 0 8px; }
.wb-count { font-size: 12px; font-weight: 400; color: #6b7280; margin-left: 4px; }
.rv-search-row { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
.rv-search {
  display: flex; align-items: center; gap: 8px; flex: 1; height: 32px; padding: 0 10px;
  border: 1px solid #e5e7eb; border-radius: 6px; background: #fff;
}
.rv-search input { flex: 1; min-width: 0; border: none; outline: none; font-size: 14px; font-family: inherit; color: #1e293b; }
.rv-search-row .btn { height: 28px; width: 48px; padding: 0; justify-content: center; font-size: 12.8px; border-radius: 4.8px; }
.rv-empty {
  height: 160px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
  padding: 0 16px; border: 1px dashed #e5e7eb; border-radius: 8px; background: transparent; font-size: 14px; color: #6b7280;
}
.rv-list { display: flex; flex-direction: column; gap: 8px; }
.rv-row {
  display: flex; align-items: center; gap: 12px; height: 52px; padding: 0 14px; background: #fff;
  border: 1px solid #e5e7eb; border-radius: 6px; font-size: 13px; cursor: pointer;
}
.rv-row:hover { border-color: var(--primary); }
.rv-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rv-go { color: var(--primary); font-size: 12px; }
</style>
