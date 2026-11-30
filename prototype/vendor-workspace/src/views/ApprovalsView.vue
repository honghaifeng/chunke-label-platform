<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { db } from '@/api/state'
import { vendorApi } from '@/api/vendor'
import { loadInvitations } from '@/api/sync'
import { toast } from '@/composables/toast'

const router = useRouter()
const loading = ref(false)

async function refresh() {
  loading.value = true
  try {
    await loadInvitations()
  } catch (e) {
    toast((e as Error).message || '审批列表加载失败', 'err')
  } finally {
    loading.value = false
  }
}

async function decide(id: number, result: 'approved' | 'rejected') {
  try {
    await vendorApi.decideInvitation(id, result)
    toast(result === 'approved' ? '已通过申请' : '已拒绝申请', 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '操作失败', 'err')
  }
}

onMounted(refresh)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>审批管理</h1>
      <span class="sub">处理通过链接 / 邮件加入组织的成员申请</span>
    </div>

    <div v-if="!db.approvals.length" class="empty">
      <div class="empty-ico"><Icon name="checkCircle" :size="24" color="#3b82f6" /></div>
      <p class="empty-title">暂无待审批请求</p>
      <p class="empty-sub">当成员通过链接申请加入或选择「需审批」加入策略时，请求会出现在这里。</p>
      <button class="btn" @click="router.push('/vendor/org/invitations')">
        <Icon name="mail" :size="13" color="#4b5563" />
        去邀请成员
      </button>
    </div>

    <div v-else class="panel">
      <table class="table">
        <thead><tr><th>申请人</th><th>组织</th><th>角色</th><th>来源</th><th>申请时间</th><th style="width: 160px">操作</th></tr></thead>
        <tbody>
          <tr v-for="a in db.approvals" :key="a.id">
            <td>{{ a.name || '链接申请' }}</td>
            <td>{{ a.org || '—' }}</td>
            <td>{{ a.roleLabel }}</td>
            <td>{{ a.modeLabel }}</td>
            <td>{{ a.createdAt }}</td>
            <td>
              <button class="btn sm primary" @click="decide(a.id, 'approved')">通过</button>
              <button class="btn sm ghost" style="color: var(--danger)" @click="decide(a.id, 'rejected')">拒绝</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.empty { padding: 86px 16px 96px; text-align: center; }
.empty-ico {
  width: 52px; height: 52px; margin: 0 auto 16px; border-radius: 14px;
  background: #eff6ff; display: grid; place-items: center;
}
.empty-title { font-size: 16px; font-weight: 600; color: var(--ink-1); margin: 0 0 8px; }
.empty-sub { font-size: 14px; color: var(--ink-3); margin: 0 auto 18px; max-width: 460px; line-height: 1.6; }
</style>
