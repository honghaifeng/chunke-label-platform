<script setup lang="ts">
import { onMounted, ref } from 'vue'
import Modal from '@/components/Modal.vue'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'

const tab = ref<'inbox' | 'mine'>('inbox')
const requests = ref<any[]>([])
const loading = ref(false)
const showCreate = ref(false)
const saving = ref(false)
const form = ref({ orgCode: '', message: '' })

async function load() {
  loading.value = true
  try {
    const resp = await vendorApi.partnerRequests(tab.value)
    requests.value = resp.requests
  } catch (e) {
    toast((e as Error).message || '合作申请加载失败', 'err')
  } finally {
    loading.value = false
  }
}

onMounted(load)

async function switchTab(t: 'inbox' | 'mine') {
  tab.value = t
  await load()
}

function statusClass(s: string) {
  if (s === '已通过') return 'green'
  if (s === '已拒绝') return 'red'
  return 'blue'
}

async function decide(req: any, result: 'approved' | 'rejected') {
  try {
    await vendorApi.decidePartnerRequest(req.id, result)
    toast(result === 'approved' ? '已同意合作' : '已拒绝申请', 'ok')
    await load()
  } catch (e) {
    toast((e as Error).message || '处理失败', 'err')
  }
}

async function create() {
  if (!form.value.orgCode.trim()) {
    toast('请填写对方组织编码', 'err')
    return
  }
  saving.value = true
  try {
    const resp = await vendorApi.createPartnerRequest({
      orgCode: form.value.orgCode.trim(),
      message: form.value.message.trim()
    })
    toast(`已向「${resp.toOrg}」发出合作申请`, 'ok')
    showCreate.value = false
    form.value = { orgCode: '', message: '' }
    await switchTab('mine')
  } catch (e) {
    toast((e as Error).message || '发送失败', 'err')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>合作申请</h1>
      <span class="sub">管理收到和发出的合作申请</span>
      <div class="spacer"></div>
      <button class="btn primary" @click="showCreate = true">发起合作申请</button>
    </div>

    <div class="panel">
      <div class="seg tabs-pad">
        <button :class="{ on: tab === 'inbox' }" @click="switchTab('inbox')">待我处理</button>
        <button :class="{ on: tab === 'mine' }" @click="switchTab('mine')">我的申请</button>
      </div>

      <table v-if="requests.length" class="table">
        <thead>
          <tr>
            <th style="width: 180px">{{ tab === 'inbox' ? '申请方' : '接收方' }}</th>
            <th>附言</th>
            <th style="width: 110px">状态</th>
            <th style="width: 170px">申请时间</th>
            <th style="width: 150px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in requests" :key="r.id">
            <td>{{ tab === 'inbox' ? r.fromOrg : r.toOrg }}</td>
            <td class="muted">{{ r.message || '—' }}</td>
            <td><span class="tag" :class="statusClass(r.status)">{{ r.status }}</span></td>
            <td class="muted">{{ r.createdAt }}</td>
            <td>
              <template v-if="tab === 'inbox' && r.statusKey === 'pending'">
                <button class="btn link" @click="decide(r, 'approved')">同意</button>
                <button class="btn link danger" @click="decide(r, 'rejected')">拒绝</button>
              </template>
              <span v-else class="muted">—</span>
            </td>
          </tr>
        </tbody>
      </table>

      <div v-else class="empty">
        <p class="empty-title">{{ loading ? '加载中…' : (tab === 'inbox' ? '暂无待处理申请' : '暂无我的申请') }}</p>
        <p class="empty-sub">
          {{ tab === 'inbox' ? '其它组织发起的合作申请会出现在这里。' : '你发起或受邀的合作申请会出现在这里。' }}
        </p>
      </div>
    </div>

    <Modal v-if="showCreate" title="发起合作申请" @close="showCreate = false">
      <div class="field">
        <label>对方组织编码或名称 <span class="req">*</span></label>
        <input v-model="form.orgCode" class="input" placeholder="例如：east / 华东交付中心" />
      </div>
      <div class="field">
        <label>附言</label>
        <textarea v-model="form.message" class="textarea" rows="3" placeholder="简单说明合作意向"></textarea>
      </div>
      <template #foot>
        <button class="btn" @click="showCreate = false">取消</button>
        <button class="btn primary" :disabled="saving" @click="create">发送申请</button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.tabs-pad { margin: 14px 16px 0; }
.empty { padding: 56px 16px 64px; text-align: center; }
.empty-title { font-size: 13px; color: var(--ink-2); margin: 0 0 4px; }
.empty-sub { font-size: 12px; color: var(--ink-3); margin: 0; }
.btn.link.danger { color: var(--danger); }
.field { margin-bottom: 12px; }
.field label { display: block; font-size: 12px; color: var(--ink-3); margin-bottom: 4px; }
.field .input, .field .textarea { width: 100%; }
.req { color: var(--danger); }
</style>
