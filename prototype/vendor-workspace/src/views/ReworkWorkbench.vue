<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'

const route = useRoute()
const router = useRouter()
const pid = computed(() => Number(route.params.pid))

const keyword = ref('')
const reason = ref('all')
const rows = ref<any[]>([])
const loading = ref(false)

const list = computed(() => rows.value.filter((r) =>
  (!keyword.value || String(r.taskId).includes(keyword.value.trim())) &&
  (reason.value === 'all' || r.reason === reason.value)
))

async function refresh() {
  loading.value = true
  try {
    const { items } = await vendorApi.reworkEvents(pid.value, 'mine')
    rows.value = items
  } catch (e) {
    toast((e as Error).message || '返修任务加载失败', 'err')
  } finally {
    loading.value = false
  }
}

function continuous() {
  if (!list.value.length) {
    toast('当前没有分配给你的待返修任务', 'info')
    return
  }
  open(list.value[0].taskId)
}

function open(tid: number) {
  router.push(`/vendor/project/${pid.value}/long-audio/annotate/${tid}`)
}

onMounted(refresh)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>返修工作台</h1>
      <span class="sub">集中修复分配给我的返修任务，可按顺序连续作业。</span>
    </div>

    <div class="rw-card">
      <div class="rw-toolbar">
        <div class="rw-search">
          <Icon name="search" :size="14" color="#8a919f" />
          <input v-model="keyword" placeholder="按任务 ID 搜索" />
        </div>
        <div class="rw-sel" @click="reason = reason === 'all' ? '其他' : 'all'">
          <span>{{ reason === 'all' ? '全部原因' : reason }}</span>
          <Icon name="caretUpDown" :size="13" color="#8a919f" />
        </div>
        <button class="btn rw-refresh" :disabled="loading" @click="refresh"><Icon name="refresh" :size="13" />刷新</button>
        <button class="btn primary rw-primary" @click="continuous"><Icon name="play" :size="12" color="#fff" />连续返修</button>
      </div>

      <div class="rw-tablewrap">
        <table class="rw-table">
          <thead>
            <tr>
              <th style="width: 138px">任务</th>
              <th style="width: 222px">返修方式</th>
              <th style="width: 138px">来源</th>
              <th>返修原因</th>
              <th style="width: 222px">返修次数</th>
              <th style="width: 138px; text-align: right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!list.length">
              <td colspan="6" class="rw-empty">当前没有待返修任务</td>
            </tr>
            <tr v-for="r in list" :key="r.taskId">
              <td><a class="rw-link" @click="open(r.taskId)">#{{ r.taskId }}</a></td>
              <td>{{ r.method }}</td>
              <td>{{ r.source }}</td>
              <td>
                <div>{{ r.reason }}</div>
                <div v-if="r.comment && r.comment !== r.reason" class="rw-note">{{ r.comment }}</div>
                <div v-for="n in r.segmentNotes || []" :key="n" class="rw-note">{{ n }}</div>
                <div v-if="r.reviewer" class="rw-by">质检员 {{ r.reviewer }}</div>
              </td>
              <td>{{ r.times }} 次 · {{ r.status }}</td>
              <td style="text-align: right">
                <button class="btn sm ghost" @click="open(r.taskId)">去返修</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="rw-foot">
        <span>共 {{ list.length }} 条</span>
        <div class="spacer"></div>
        <button class="page-btn" disabled>上一页</button>
        <span class="pg">1 / 1</span>
        <button class="page-btn" disabled>下一页</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rw-note { margin-top: 2px; color: #b42318; font-size: 12px; line-height: 1.6; }
.rw-by { margin-top: 2px; color: #98a2b3; font-size: 12px; }
.page-head { margin: -24px -24px 24px; border-bottom: none; position: sticky; top: -24px; z-index: 5; }
.rw-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 40px 24px 36px; margin: 48px 0 0; }
.rw-toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
.rw-search {
  display: flex; align-items: center; gap: 8px; flex: 1; height: 32px; padding: 0 10px;
  border: 1px solid #e5e7eb; border-radius: 6px; background: #fff;
}
.rw-search input { flex: 1; min-width: 0; border: none; outline: none; font-size: 14px; font-family: inherit; color: #1e293b; }
.rw-sel {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 208px; height: 32px;
  padding: 0 10px; border: 1px solid #e5e7eb; border-radius: 6px; font-size: 14px; color: #1e293b;
  background: #fff; cursor: pointer;
}
.rw-refresh { width: 80px; height: 32px; font-size: 14px; background: #f9fafb; }
.rw-primary { width: 108px; height: 32px; font-size: 14px; }
.rw-tablewrap { border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; }
.rw-table { width: 100%; border-collapse: collapse; }
.rw-table th {
  height: 40px; padding: 0 8px; background: #f8fafc; font-size: 12px; font-weight: 500;
  color: #111827; text-align: left; white-space: nowrap;
}
.rw-table td { padding: 0 8px; font-size: 14px; color: #1e293b; }
.rw-table tbody td { height: 44px; }
.rw-link { color: #111827; font-weight: 600; cursor: pointer; }
.rw-link:hover { color: var(--primary); }
.rw-empty { height: 112px; text-align: center; color: #6b7280; }
.rw-foot { display: flex; align-items: center; gap: 8px; padding: 18px 0 0; font-size: 14px; color: #6b7280; }
.rw-foot .spacer, .rw-toolbar .spacer { flex: 1; }
.pg { padding: 0 4px; font-size: 14px; }
.page-btn {
  height: 28px; padding: 0 10px; border: 1px solid #e5e7eb; border-radius: 4.8px; background: #fff;
  color: #cbd5e1; font-size: 12.8px; font-family: inherit;
}
</style>
