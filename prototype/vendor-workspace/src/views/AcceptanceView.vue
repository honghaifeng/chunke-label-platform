<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { db, projectById } from '@/api/state'
import StatusTag from '@/components/StatusTag.vue'
import { toast } from '@/composables/toast'
import Icon from '@/components/Icon.vue'
import { vendorApi } from '@/api/vendor'
import Modal from '@/components/Modal.vue'
import QianchengExportModal from '@/components/QianchengExportModal.vue'
import { loadDeliveries } from '@/api/sync'

const route = useRoute()
const router = useRouter()
const pid = computed(() => Number(route.params.pid))
const project = computed(() => projectById(pid.value))
const batches = computed(() => db.batches.filter((b: any) => b.projectId === pid.value))
const tab = ref<'nodes' | 'batches'>('nodes')
const chip = ref('全部')

const chips = ['全部', '待提交', '待分配验收员', '验收中', '平台验收通过', '平台驳回', '申诉中', '已废弃']

const nodeRows = computed(() => db.nodes
  .filter((n: any) => n.projectId === pid.value)
  .filter((n: any) => chip.value === '全部' || n.status === chip.value)
  .map((n: any) => ({
    id: n.nodeId,
    name: n.name,
    acceptorId: n.acceptorId ?? null,
    annotator: '—',
    qc: '—',
    tasks: `${n.tasks} 条/${n.hours}h`,
    accuracy: n.accuracy ? `${Number(n.accuracy).toFixed(2)}%` : '–',
    accuracySub: '',
    cer: n.cer ? `${n.cer}%` : '–',
    status: n.status,
    batch: n.batch || '—',
    createdAt: n.updatedAt || ''
  })))

const accStats = computed(() => {
  const nodes = db.nodes.filter((n: any) => n.projectId === pid.value)
  const batched = nodes.filter((n: any) => n.batch)
  return {
    total: nodes.length,
    unbatched: nodes.length - batched.length,
    batched: batched.length,
    hours: Math.round(nodes.reduce((s: number, n: any) => s + (n.hours || 0), 0) * 100) / 100
  }
})

async function refresh() {
  try {
    await loadDeliveries(pid.value)
  } catch (e) {
    toast((e as Error).message || '交付数据加载失败', 'err')
  }
}

async function submitFirst() {
  const b: any = batches.value.find((x: any) => x.status === '待提交')
  if (!b) {
    toast('没有待提交的批次', 'info')
    return
  }
  try {
    await vendorApi.submitBatch(b.batchId)
    toast('已提交平台验收', 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '提交失败', 'err')
  }
}

async function acceptBatch(b: any) {
  try {
    await vendorApi.acceptBatch(b.batchId, { result: 'approved', comment: '交付工作台验收通过' })
    toast(`批次 ${b.id} 验收通过`, 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '验收失败', 'err')
  }
}

/* ---- G7：新建交付批次 ---- */
const showBatch = ref(false)
const showQiancheng = ref(false)
const batchForm = ref({ name: '', tasks: 0, hours: 0 })
const acceptors = ref<{ id: number; name: string; roleLabel: string }[]>([])
const savingBatch = ref(false)

async function openBatch() {
  batchForm.value = { name: `交付批次 ${new Date().toLocaleDateString('zh-CN')}`, tasks: 0, hours: 0 }
  showBatch.value = true
  try {
    acceptors.value = (await vendorApi.deliveryAcceptors(pid.value)).acceptors
  } catch {
    acceptors.value = []
  }
}

async function submitBatch() {
  if (!batchForm.value.name.trim()) {
    toast('请填写批次名称', 'err')
    return
  }
  savingBatch.value = true
  try {
    await vendorApi.createBatch(pid.value, {
      name: batchForm.value.name.trim(),
      tasks: Number(batchForm.value.tasks) || 0,
      hours: Number(batchForm.value.hours) || 0
    })
    toast('批次已创建', 'ok')
    showBatch.value = false
    tab.value = 'batches'
    await refresh()
  } catch (e) {
    toast((e as Error).message || '创建批次失败', 'err')
  } finally {
    savingBatch.value = false
  }
}

/* ---- G9：节点验收员绑定到用户 ---- */
async function loadAcceptors() {
  try {
    acceptors.value = (await vendorApi.deliveryAcceptors(pid.value)).acceptors
  } catch {
    acceptors.value = []
  }
}

async function setNodeAcceptor(node: any, ev: Event) {
  const raw = (ev.target as HTMLSelectElement).value
  try {
    await vendorApi.updateNode(pid.value, node.id, { acceptorId: raw ? Number(raw) : null })
    toast('验收员已更新', 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '更新失败', 'err')
    await refresh()
  }
}

async function createNode() {
  const name = window.prompt('验收节点名称', `验收节点 ${new Date().toLocaleDateString('zh-CN')}`)
  if (!name) return
  try {
    await vendorApi.createNode(pid.value, { name, tasks: 0, hours: 0 })
    toast('已创建验收节点', 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '创建失败', 'err')
  }
}

onMounted(async () => {
  await refresh()
  await loadAcceptors()
})
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>交付工作台</h1>
      <span class="sub">管理交付节点与批次，提交平台验收</span>
    </div>

    <div class="seg-row">
      <div class="seg">
        <button :class="{ on: tab === 'nodes' }" @click="tab = 'nodes'">交付节点</button>
        <button :class="{ on: tab === 'batches' }" @click="tab = 'batches'">交付批次</button>
      </div>
    </div>

    <div class="acc-body">
      <div class="acc-actions">
        <button class="btn" @click="submitFirst">
          <Icon name="upload" :size="13" />提交平台验收
        </button>
        <button class="btn primary" @click="openBatch">
          <Icon name="plus" :size="13" color="#fff" />新建交付批次
        </button>
        <button class="btn" @click="createNode">
          <Icon name="plus" :size="13" color="#404040" />创建验收节点
        </button>
        <button class="btn" @click="showQiancheng = true">
          <Icon name="download" :size="13" color="#404040" />导出千城交付包
        </button>
      </div>

      <div class="acc-stats">
        <div class="acc-stat">
          <div class="stat-top"><span>节点总数</span><Icon name="info" :size="12" color="#9ca3af" /></div>
          <div class="stat-value">{{ accStats.total }}</div>
          <Icon class="stat-ico" name="cube" :size="16" color="#9ca3af" />
        </div>
        <div class="acc-stat">
          <div class="stat-top"><span>未组批节点</span><Icon name="info" :size="12" color="#9ca3af" /></div>
          <div class="stat-value">{{ accStats.unbatched }}</div>
          <Icon class="stat-ico" name="clipboard" :size="16" color="#9ca3af" />
        </div>
        <div class="acc-stat">
          <div class="stat-top"><span>已入批节点</span><Icon name="info" :size="12" color="#9ca3af" /></div>
          <div class="stat-value">{{ accStats.batched }}</div>
          <Icon class="stat-ico" name="cube" :size="16" color="#9ca3af" />
        </div>
        <div class="acc-stat">
          <div class="stat-top"><span>有效节点时长</span><Icon name="info" :size="12" color="#9ca3af" /></div>
          <div class="stat-value">{{ accStats.hours }}<span>h</span></div>
          <Icon class="stat-ico" name="clock" :size="16" color="#9ca3af" />
        </div>
      </div>

      <template v-if="tab === 'nodes'">
        <div class="acc-card">
          <div class="chip-bar">
            <button v-for="c in chips" :key="c" class="chip" :class="{ on: chip === c }" @click="chip = c">{{ c }}</button>
          </div>
          <div class="filter-row">
            <div class="sel-wrap">
              <select><option>全部标注员</option><option>泽漆</option></select>
              <Icon name="caretUpDown" :size="13" color="#9ca3af" />
            </div>
            <div class="sel-wrap">
              <select><option>全部质检员</option><option>杭州春客</option></select>
              <Icon name="caretUpDown" :size="13" color="#9ca3af" />
            </div>
            <span class="fl">句准率</span>
            <input class="mini-input" placeholder="最小值" />
            <span class="fl">句准率最大值</span>
            <input class="mini-input" placeholder="最大值" />
            <div class="spacer"></div>
            <button class="back-btn" disabled>退回返修</button>
            <span class="count">共 {{ nodeRows.length }} 条</span>
            <button class="reset-link" @click="toast('已重置筛选', 'info')">重置筛选</button>
          </div>

          <table class="acc-table">
            <thead>
              <tr>
                <th style="width: 34.5px"><input type="checkbox" /></th>
                <th style="width: 151px">节点名称</th>
                <th style="width: 86px">标注员</th>
                <th style="width: 103px">质检员</th>
                <th style="width: 130px">验收员</th>
                <th style="width: 130px">任务 / 时长</th>
                <th style="width: 120px">句准率</th>
                <th style="width: 110px">综合 CER</th>
                <th style="width: 130px">节点状态</th>
                <th style="width: 200px">所属批次</th>
                <th>创建时间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="n in nodeRows" :key="n.name">
                <td><input type="checkbox" /></td>
                <td><span class="node-link">{{ n.name }}</span></td>
                <td>{{ n.annotator }}</td>
                <td>{{ n.qc }}</td>
                <td>
                  <select class="acc-select" :value="n.acceptorId ?? ''" @change="setNodeAcceptor(n, $event)">
                    <option value="">未分配</option>
                    <option v-for="a in acceptors" :key="a.id" :value="a.id">{{ a.name }}</option>
                  </select>
                </td>
                <td>{{ n.tasks }}</td>
                <td>
                  <div class="acc">{{ n.accuracy }}</div>
                  <div v-if="n.accuracySub" class="acc-sub">{{ n.accuracySub }}</div>
                </td>
                <td>{{ n.cer }}</td>
                <td>
                  <span class="state-pill" :class="n.status === '平台验收通过' ? 'green' : 'gray'">{{ n.status }}</span>
                </td>
                <td><span class="batch-link">{{ n.batch }}</span></td>
                <td class="created">{{ n.createdAt }}</td>
              </tr>
            </tbody>
          </table>

          <div class="tbl-foot">
            <span class="muted">已选 0 个节点，其中 0 个可组批</span>
            <div class="spacer"></div>
            <span class="muted">共 {{ nodeRows.length }} 条</span>
            <button class="page-btn" disabled>‹</button>
            <span class="muted">1 / 1</span>
            <button class="page-btn" disabled>›</button>
          </div>
        </div>
      </template>

    <template v-else>
      <div class="acc-card">
        <table class="acc-table">
          <thead>
            <tr><th style="width: 150px">批次编号</th><th>批次名称</th><th style="width: 90px">任务数</th><th style="width: 100px">时长(h)</th><th style="width: 130px">验收员</th><th style="width: 120px">状态</th><th style="width: 120px">操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="b in batches" :key="b.id">
              <td>{{ b.id }}</td>
              <td>{{ b.name }}</td>
              <td>{{ b.tasks }}</td>
              <td>{{ b.hours }}</td>
              <td>{{ b.acceptor || '—' }}</td>
              <td><StatusTag :text="b.status" /></td>
              <td>
                <button class="btn sm ghost" @click="b.batchId && vendorApi.submitBatch(b.batchId).then(refresh)">提交</button>
                <button class="btn sm ghost" @click="acceptBatch(b)">验收</button>
                <button class="btn sm ghost" @click="router.push(`/vendor/project/${pid}/acceptance/nodes`)">节点</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="muted note">
        批次状态：待提交 / 待分配验收员 / 验收中 / 通过 / 驳回 / 申诉中 / 已废弃；节点状态：待提交 / 待分配验收员 / 验收中 / 平台验收通过 / 平台驳回 / 申诉中。
      </div>
    </template>
    </div>

    <Modal v-if="showBatch" title="新建交付批次" @close="showBatch = false">
      <div class="b-field">
        <label>批次名称 <span class="req">*</span></label>
        <input v-model="batchForm.name" class="input" placeholder="例如：第一批交付" />
      </div>
      <div class="b-field">
        <label>任务数</label>
        <input v-model.number="batchForm.tasks" class="input" type="number" min="0" />
      </div>
      <div class="b-field">
        <label>有效时长 (小时)</label>
        <input v-model.number="batchForm.hours" class="input" type="number" min="0" step="0.5" />
      </div>
      <template #foot>
        <button class="btn" @click="showBatch = false">取消</button>
        <button class="btn primary" :disabled="savingBatch" @click="submitBatch">创建批次</button>
      </template>
    </Modal>
    <QianchengExportModal v-if="showQiancheng" :pid="pid" @close="showQiancheng = false" />
  </div>
</template>

<style scoped>
.page-head { margin-bottom: 0; }
.seg-row { margin: 4px 0 8px; }
.seg { background: #f2f3f5; }
.seg button { height: 32px; padding: 0 16px; font-size: 14px; }
.seg button.on { background: #f9fafb; box-shadow: 0 1px 2px rgba(0, 0, 0, .06); }
.acc-body { padding: 24px; }
.acc-actions { display: flex; justify-content: flex-end; gap: 8px; margin-bottom: 12px; }
.acc-actions .btn { height: 32px; font-size: 14px; }
.acc-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-bottom: 12px; }
.acc-stat { position: relative; min-height: 92px; padding: 14px; background: #fff; border-radius: 6px; box-shadow: 0 1px 2px rgba(16, 24, 40, .05); }
.stat-top { display: flex; align-items: center; gap: 4px; font-size: 13px; color: #6b7280; }
.stat-ico { position: absolute; top: 16px; right: 16px; }
.stat-value { margin-top: 8px; font-size: 20px; font-weight: 600; color: #111827; line-height: 26px; }
.stat-value span { font-size: 12px; font-weight: 400; color: #6b7280; margin-left: 2px; }
.acc-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; }
.chip-bar { display: flex; align-items: center; gap: 4px; padding: 12px; background: #fafafa; border-bottom: 1px solid #f1f5f9; overflow-x: auto; }
.chip {
  height: 32px; padding: 0 12px; border: none; border-radius: 6px; background: transparent;
  color: #6b7280; font-size: 13px; font-family: inherit; cursor: pointer; white-space: nowrap;
}
.chip.on { background: #fff; color: #111827; font-weight: 500; box-shadow: 0 1px 2px rgba(0, 0, 0, .06); }
.filter-row { display: flex; align-items: center; gap: 8px; padding: 12px 16px; flex-wrap: wrap; }
.sel-wrap {
  position: relative; display: flex; align-items: center; width: 130px; height: 28px; padding: 0 24px 0 8px;
  border: 1px solid var(--line); border-radius: 6px; background: #fff;
}
.sel-wrap select { flex: 1; min-width: 0; border: none; outline: none; background: transparent; appearance: none; font-size: 12px; font-family: inherit; }
.sel-wrap > svg { position: absolute; right: 7px; }
.fl { font-size: 12px; color: var(--ink-3); }
.mini-input { width: 76px; height: 28px; padding: 0 8px; border: 1px solid var(--line); border-radius: 6px; font-size: 12px; font-family: inherit; outline: none; }
.spacer { flex: 1; }
.back-btn {
  height: 28px; padding: 0 10px; border: 1px solid #fecaca; border-radius: 6px; background: #fff;
  color: #ef4444; font-size: 12px; font-family: inherit;
}
.back-btn:disabled { opacity: .55; }
.count { font-size: 12px; color: var(--ink-2); }
.reset-link { border: none; background: transparent; color: var(--primary); font-size: 12px; font-family: inherit; cursor: pointer; padding: 0; }
.acc-table { width: 100%; border-collapse: collapse; }
.acc-table th {
  height: 40px; padding: 0 8px; background: #f8fafc; font-size: 13px; font-weight: 500;
  color: #6b7280; text-align: left; white-space: nowrap;
}
.acc-table td { height: 55px; padding: 0 8px; font-size: 13px; color: #1e293b; border-bottom: 1px solid #f1f5f9; }
.acc-table tbody tr:last-child td { border-bottom: none; }
.node-link { color: #111827; font-weight: 500; }
.acc { font-weight: 600; color: var(--ink-1); }
.acc-sub { font-size: 11px; color: var(--ink-3); }
.state-pill { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 999px; font-size: 11px; font-weight: 500; }
.state-pill.green { background: #ecfdf5; color: #059669; }
.state-pill.gray { background: #f3f4f6; color: var(--ink-3); }
.batch-link { color: var(--primary); display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.created { color: #6b7280; white-space: nowrap; }
.tbl-foot { display: flex; align-items: center; gap: 8px; padding: 12px 16px; font-size: 12px; }
.page-btn {
  width: 28px; height: 28px; border: 1px solid var(--line); border-radius: 4.8px; background: #fff;
  color: #9ca3af; font-size: 14px; font-family: inherit;
}
.page-btn:disabled { cursor: not-allowed; }
.note { margin-top: 12px; font-size: 11px; }
.acc-select {
  height: 26px; max-width: 118px; border: 1px solid var(--line-strong); border-radius: 4px;
  background: #fff; font-size: 12px; font-family: inherit; color: var(--ink-2);
}
.b-field { margin-bottom: 12px; }
.b-field label { display: block; font-size: 12px; color: var(--ink-3); margin-bottom: 4px; }
.b-field .input { width: 100%; }
.req { color: var(--danger); }
</style>
