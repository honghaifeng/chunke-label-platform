<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'

const router = useRouter()

const activeTab = ref('all')
const selected = ref<number[]>([])
const groups = ref<any[]>([])
const tabs = ref<{ key: string; label: string; count: number }[]>([])
const cards = ref<Record<string, number>>({})
const loading = ref(false)
const submitting = ref(false)

async function load() {
  loading.value = true
  try {
    const data = await vendorApi.auditWorkbench()
    groups.value = data.groups
    tabs.value = data.tabs
    cards.value = data.cards
    selected.value = []
  } catch (e) {
    toast((e as Error).message || '审核工作台加载失败', 'err')
  } finally {
    loading.value = false
  }
}

onMounted(load)

const cardItems = computed(() => [
  { label: '批次总数', value: cards.value.batches ?? 0 },
  { label: '验收中', value: cards.value.reviewing ?? 0 },
  { label: '验收通过', value: cards.value.approved ?? 0 },
  { label: '平台验收不通过', value: cards.value.rejected ?? 0 },
  { label: '待提交节点', value: cards.value.pendingNodes ?? 0 }
])

const rows = computed(() => {
  const out: any[] = []
  for (const g of groups.value) {
    const nodes = activeTab.value === 'all'
      ? g.nodes
      : g.nodes.filter((n: any) => n.statusKey === activeTab.value)
    if (!nodes.length) continue
    out.push({
      kind: 'group',
      key: `g-${g.batchId ?? 'none'}`,
      name: g.batchId ? `批次 #${g.code} · ${g.name}` : g.name,
      status: g.status,
      projectName: g.projectName
    })
    for (const n of nodes) {
      out.push({
        kind: 'node',
        key: `n-${n.id}`,
        id: n.id,
        projectId: n.projectId,
        name: n.name,
        status: n.status,
        statusKey: n.statusKey,
        tasks: n.tasks,
        rate: n.accuracy ? `${Number(n.accuracy).toFixed(2)}%` : '—',
        rateSub: n.accuracy ? '节点句准率' : '暂无有效评估句',
        createdAt: n.createdAt
      })
    }
  }
  return out
})

const pendingNodeIds = computed(() =>
  rows.value.filter((r: any) => r.kind === 'node' && r.statusKey === 'pending').map((r: any) => r.id)
)
const allChecked = computed(() =>
  pendingNodeIds.value.length > 0 && pendingNodeIds.value.every((id: number) => selected.value.includes(id))
)

function toggle(id: number) {
  selected.value = selected.value.includes(id)
    ? selected.value.filter((x) => x !== id)
    : [...selected.value, id]
}

function toggleAll() {
  selected.value = allChecked.value ? [] : [...pendingNodeIds.value]
}

function statusClass(s: string) {
  if (s === '平台验收通过' || s === '验收通过') return 'green'
  if (s === '平台验收不通过' || s === '验收不通过') return 'red'
  if (s === '验收中') return 'blue'
  return 'gray'
}

async function submitSelected() {
  if (!selected.value.length) return
  submitting.value = true
  try {
    const resp = await vendorApi.auditSubmit(selected.value)
    toast(`已提交 ${resp.submitted} 个节点到平台验收`, 'ok')
    await load()
  } catch (e) {
    toast((e as Error).message || '提交失败', 'err')
  } finally {
    submitting.value = false
  }
}

async function removeSelected() {
  if (!selected.value.length) return
  if (!window.confirm(`确认删除选中的 ${selected.value.length} 个节点？`)) return
  const targets = rows.value.filter((r: any) => r.kind === 'node' && selected.value.includes(r.id))
  let done = 0
  for (const t of targets) {
    try {
      await vendorApi.deleteNode(t.projectId, t.id)
      done += 1
    } catch (e) {
      toast((e as Error).message || '删除失败', 'err')
      break
    }
  }
  if (done) toast(`已删除 ${done} 个节点`, 'ok')
  await load()
}

function detail(row: any) {
  if (row.projectId) router.push(`/vendor/project/${row.projectId}/acceptance`)
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>审核工作台</h1>
    </div>

    <div class="stat-grid">
      <div v-for="c in cardItems" :key="c.label" class="stat-card">
        <div class="label">{{ c.label }}</div>
        <div class="value">{{ c.value }}</div>
      </div>
    </div>

    <div class="panel">
      <div class="tabs tabs-count">
        <div
          v-for="t in tabs" :key="t.key" class="tab"
          :class="{ active: activeTab === t.key }" @click="activeTab = t.key"
        >
          {{ t.label }}<span class="cnt" :class="{ zero: t.count === 0 }">{{ t.count }}</span>
        </div>
      </div>

      <div class="filter-bar">
        <label class="chk">
          <input type="checkbox" :checked="allChecked" @change="toggleAll" /> 全选待提交
        </label>
        <div class="spacer"></div>
        <button class="btn sm" @click="selected = []">重置</button>
        <button class="btn sm" @click="toast('退回返修需平台侧接口，暂未开放', 'info')">退回返修</button>
        <button class="btn sm danger" :disabled="!selected.length" @click="removeSelected">删除</button>
        <button class="btn primary sm" :disabled="!selected.length || submitting" @click="submitSelected">
          提交平台验收 {{ selected.length }}
        </button>
      </div>

      <table class="table">
        <thead>
          <tr><th style="width: 42px"></th><th>批次号 · 节点名称</th><th style="width: 120px">状态</th><th style="width: 90px">任务数</th><th style="width: 180px">节点句准率</th><th style="width: 150px">创建时间</th><th style="width: 90px">操作</th></tr>
        </thead>
        <tbody>
          <template v-for="r in rows" :key="r.key">
            <tr v-if="r.kind === 'group'" class="group-row">
              <td></td>
              <td colspan="2"><span class="grp">{{ r.name }}</span></td>
              <td colspan="4"><span v-if="r.status" class="tag" :class="statusClass(r.status)">{{ r.status }}</span></td>
            </tr>
            <tr v-else :class="{ selected: selected.includes(r.id) }">
              <td><input type="checkbox" :checked="selected.includes(r.id)" @change="toggle(r.id)" /></td>
              <td class="node-name">{{ r.name }}</td>
              <td><span class="tag" :class="statusClass(r.status)">{{ r.status }}</span></td>
              <td>{{ r.tasks || '—' }}</td>
              <td>
                <div class="rate">{{ r.rate }}</div>
                <div v-if="r.rateSub" class="rate-sub">{{ r.rateSub }}</div>
              </td>
              <td class="muted">{{ r.createdAt || '—' }}</td>
              <td><button class="btn link" @click="detail(r)">详情</button></td>
            </tr>
          </template>
        </tbody>
      </table>

      <div v-if="!rows.length" class="empty">
        <p class="empty-title">{{ loading ? '加载中…' : '暂无审核节点' }}</p>
        <p class="empty-sub">在「交付工作台」创建批次与节点后，会在这里按批次汇总展示。</p>
      </div>

      <div class="pager">
        <span class="muted small">共 {{ rows.filter((r: any) => r.kind === 'node').length }} 个节点</span>
        <div class="spacer"></div>
        <button class="btn sm" disabled>上一页</button>
        <button class="btn sm" disabled>下一页</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 14px; }
.stat-card { background: #fff; border: 1px solid var(--line); border-radius: var(--radius-lg); padding: 14px 16px; box-shadow: var(--shadow); }
.stat-card .label { font-size: 12px; color: var(--ink-3); margin-bottom: 6px; }
.stat-card .value { font-size: 22px; font-weight: 600; font-family: var(--mono); }
.tabs-count { padding: 0 8px; overflow-x: auto; }
.tabs-count .tab { white-space: nowrap; }
.cnt { margin-left: 5px; font-size: 11px; color: var(--ink-2); background: #f2f3f5; border-radius: 8px; padding: 0 5px; }
.cnt.zero { color: var(--ink-4); }
.filter-bar { display: flex; align-items: center; gap: 8px; padding: 10px 16px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.spacer { flex: 1; }
.small { font-size: 12px; }
.chk { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--ink-2); }
.chk input { accent-color: var(--primary); }
.group-row td { background: #fafbfc; }
.grp { font-size: 12px; font-weight: 600; color: var(--ink-1); }
.node-name { padding-left: 26px !important; color: var(--ink-1); }
.rate { font-size: 12px; }
.rate-sub { font-size: 11px; color: var(--ink-3); margin-top: 2px; }
.danger { color: var(--danger); border-color: #f6c6c2; }
.pager { display: flex; align-items: center; gap: 8px; padding: 12px 16px; }
tbody input[type=checkbox] { accent-color: var(--primary); }
.empty { padding: 40px 16px 44px; text-align: center; }
.empty-title { font-size: 13px; color: var(--ink-2); margin: 0 0 4px; }
.empty-sub { font-size: 12px; color: var(--ink-3); margin: 0; }
</style>
