<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'

const router = useRouter()

const status = ref('')
const node = ref('')
const qcStatus = ref('')
const scope = ref('me')
const page = ref(1)
const size = 20

const items = ref<any[]>([])
const total = ref(0)
const nodes = ref<string[]>([])
const loading = ref(false)

const statusOptions = [
  { value: '', label: '全部状态' },
  { value: 'draft', label: '标注中' },
  { value: 'submitted', label: '待质检' },
  { value: 'approved', label: '已通过' }
]
const qcOptions = [
  { value: '', label: '全部状态' },
  { value: 'none', label: '未质检' },
  { value: 'approved', label: '通过' },
  { value: 'rejected', label: '拒绝' }
]

async function load() {
  loading.value = true
  try {
    const resp = await vendorApi.myAnnotations({
      status: status.value, node: node.value, qcStatus: qcStatus.value,
      scope: scope.value, page: page.value, size
    })
    items.value = resp.items
    total.value = resp.total
  } catch (e) {
    toast((e as Error).message || '标注历史加载失败', 'err')
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  await load()
  try {
    nodes.value = (await vendorApi.annotationNodes()).nodes
  } catch {
    nodes.value = []
  }
})

async function applyFilters() {
  page.value = 1
  await load()
}

async function reset() {
  status.value = ''
  node.value = ''
  qcStatus.value = ''
  scope.value = 'me'
  page.value = 1
  await load()
}

async function turn(delta: number) {
  const next = page.value + delta
  if (next < 1 || (next - 1) * size >= total.value) return
  page.value = next
  await load()
}

function mmss(sec: number) {
  const s = Math.round(sec || 0)
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

function qcClass(s: string) {
  if (s === '通过') return 'green'
  if (s === '拒绝') return 'red'
  return 'gray'
}

function openRow(r: any) {
  router.push(`/vendor/project/${r.projectId}/long-audio/annotate/${r.taskId}`)
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>我的标注</h1>
      <span class="sub">当前账号在本项目下的标注历史记录</span>
    </div>

    <div class="panel">
      <div class="filter-bar">
        <select v-model="status" class="select" style="width: 130px" @change="applyFilters">
          <option v-for="o in statusOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
        <select v-model="node" class="select" style="width: 150px" @change="applyFilters">
          <option value="">全部节点</option>
          <option v-for="n in nodes" :key="n" :value="n">{{ n }}</option>
        </select>
        <select v-model="qcStatus" class="select" style="width: 130px" @change="applyFilters">
          <option v-for="o in qcOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
        <select v-model="scope" class="select" style="width: 120px" @change="applyFilters">
          <option value="me">仅我的</option>
          <option value="org">全组织</option>
        </select>
        <button class="btn" @click="applyFilters">刷新质检状态</button>
        <button class="btn" @click="reset">重置</button>
        <div class="spacer"></div>
        <span class="muted small">共 {{ total }} 条</span>
      </div>

      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>任务</th><th>音频</th><th>标注文本</th><th>有效性</th><th>版本</th><th>耗时</th>
              <th>质检状态</th><th>锁定状态</th><th>锁定时间</th><th>验收节点</th><th>申诉状态</th>
              <th>提交时间</th><th>操作</th>
            </tr>
          </thead>
          <tbody v-if="items.length">
            <tr v-for="r in items" :key="r.id">
              <td class="task-cell" :title="r.task">{{ r.externalId || r.task }}</td>
              <td class="muted ell" :title="r.audio">{{ r.audio }}</td>
              <td class="muted ell" :title="r.text">{{ r.text }}</td>
              <td>{{ r.validity }}</td>
              <td class="mono">v{{ r.version }}</td>
              <td>{{ mmss(r.duration) }}</td>
              <td><span class="tag" :class="qcClass(r.qcStatus)">{{ r.qcStatus }}</span></td>
              <td class="muted">{{ r.locked }}</td>
              <td class="muted">{{ r.lockedAt }}</td>
              <td class="muted">{{ r.node }}</td>
              <td class="muted">{{ r.appeal }}</td>
              <td class="muted">{{ r.submittedAt }}</td>
              <td><button class="btn link" @click="openRow(r)">查看</button></td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="!items.length" class="empty">
        <p class="empty-title">{{ loading ? '加载中…' : '暂无标注记录' }}</p>
        <p class="empty-sub">提交标注后会在这里显示</p>
      </div>

      <div v-if="total > size" class="pager">
        <span class="muted small">第 {{ page }} / {{ Math.ceil(total / size) }} 页</span>
        <div class="spacer"></div>
        <button class="btn sm" :disabled="page <= 1" @click="turn(-1)">上一页</button>
        <button class="btn sm" :disabled="page * size >= total" @click="turn(1)">下一页</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.filter-bar { display: flex; align-items: center; gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.spacer { flex: 1; }
.small { font-size: 12px; }
.table-wrap { overflow-x: auto; }
.table-wrap .table { min-width: 1180px; }
.task-cell { max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-1); }
.ell { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { padding: 40px 16px 48px; text-align: center; }
.empty-title { font-size: 13px; color: var(--ink-2); margin: 0 0 4px; }
.empty-sub { font-size: 12px; color: var(--ink-3); margin: 0; }
.pager { display: flex; align-items: center; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--line); }
</style>
