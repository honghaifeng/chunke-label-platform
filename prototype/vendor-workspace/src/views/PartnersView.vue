<script setup lang="ts">
import { onMounted, ref } from 'vue'
import Modal from '@/components/Modal.vue'
import Icon from '@/components/Icon.vue'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'

const partners = ref<any[]>([])
const loading = ref(false)
const showInvite = ref(false)
const saving = ref(false)
const form = ref({ orgCode: '', message: '' })

async function load() {
  loading.value = true
  try {
    partners.value = (await vendorApi.partners()).partners
  } catch (e) {
    toast((e as Error).message || '服务商加载失败', 'err')
  } finally {
    loading.value = false
  }
}

onMounted(load)

function openInvite() {
  form.value = { orgCode: '', message: '' }
  showInvite.value = true
}

async function invite() {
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
    showInvite.value = false
  } catch (e) {
    toast((e as Error).message || '发送失败', 'err')
  } finally {
    saving.value = false
  }
}

async function endPartner(p: any) {
  if (!window.confirm(`确认解除与「${p.name}」的合作关系？`)) return
  try {
    await vendorApi.endPartner(p.id)
    toast('已解除合作', 'ok')
    await load()
  } catch (e) {
    toast((e as Error).message || '操作失败', 'err')
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>服务商列表</h1>
      <span class="sub">管理当前活跃的合作服务商关系</span>
      <div class="spacer"></div>
      <button class="btn primary" @click="openInvite">
        <Icon name="plus" :size="13" color="#fff" />邀请服务商
      </button>
    </div>

    <div class="panel">
      <table v-if="partners.length" class="table">
        <thead>
          <tr>
            <th>服务商组织</th>
            <th style="width: 140px">状态</th>
            <th style="width: 200px">建立时间</th>
            <th style="width: 120px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in partners" :key="p.id">
            <td class="name-cell">{{ p.name }}</td>
            <td><span class="tag green dot">{{ p.status }}</span></td>
            <td class="muted">{{ p.createdAt }}</td>
            <td><button class="btn link danger" @click="endPartner(p)">解除合作</button></td>
          </tr>
        </tbody>
      </table>

      <div v-else class="empty">
        <div class="empty-art">
          <svg viewBox="0 0 64 64" width="56" height="56" aria-hidden="true">
            <circle cx="32" cy="32" r="24" fill="#f2f3f5" />
            <circle cx="26" cy="27" r="6" fill="#fff" stroke="#c9cdd4" stroke-width="2" />
            <path d="M16 44c0-6 4.5-9 10-9s10 3 10 9" fill="none" stroke="#c9cdd4" stroke-width="2" stroke-linecap="round" />
            <circle cx="42" cy="29" r="4.6" fill="#fff" stroke="#dcdfe6" stroke-width="2" />
            <path d="M36 44c0-4.6 3-7 6.6-7 3.4 0 6.4 2.4 6.4 7" fill="none" stroke="#dcdfe6" stroke-width="2" stroke-linecap="round" />
          </svg>
        </div>
        <p class="empty-title">{{ loading ? '加载中…' : '暂无合作服务商' }}</p>
        <p class="empty-sub">邀请你的服务商加入后，可以在这里管理合作关系，并向其投递任务。</p>
        <button class="btn" @click="openInvite">邀请服务商</button>
      </div>
    </div>

    <Modal v-if="showInvite" title="邀请服务商" @close="showInvite = false">
      <div class="field">
        <label>组织编码或名称 <span class="req">*</span></label>
        <input v-model="form.orgCode" class="input" placeholder="例如：east / 华东交付中心" />
        <div class="hint">对方同意后，双方会自动建立合作关系。</div>
      </div>
      <div class="field">
        <label>附言</label>
        <textarea v-model="form.message" class="textarea" rows="3" placeholder="简单说明合作意向"></textarea>
      </div>
      <template #foot>
        <button class="btn" @click="showInvite = false">取消</button>
        <button class="btn primary" :disabled="saving" @click="invite">发送申请</button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.empty { padding: 64px 16px 72px; text-align: center; }
.empty-art { display: grid; place-items: center; margin-bottom: 10px; }
.empty-title { font-size: 13px; color: var(--ink-2); margin: 0 0 4px; }
.empty-sub { font-size: 12px; color: var(--ink-3); margin: 0 0 14px; }
.name-cell { font-weight: 500; color: var(--ink-1); }
.btn.link.danger { color: var(--danger); }
.field { margin-bottom: 12px; }
.field label { display: block; font-size: 12px; color: var(--ink-3); margin-bottom: 4px; }
.field .input, .field .textarea { width: 100%; }
.hint { font-size: 11px; color: var(--ink-3); margin-top: 4px; }
.req { color: var(--danger); }
</style>
