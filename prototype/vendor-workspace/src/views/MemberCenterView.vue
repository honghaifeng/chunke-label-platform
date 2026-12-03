<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { db } from '@/api/state'
import { useSession } from '@/stores/session'
import { vendorApi } from '@/api/vendor'
import { loadOrgs, loadOrgMembers } from '@/api/sync'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import { toast } from '@/composables/toast'

const session = useSession()
const treeSelected = ref<'all' | string>('all')
const tab = ref<'active' | 'disabled'>('active')
const scope = ref<'internal' | 'external'>('internal')
const keyword = ref('')
const idKeyword = ref('')

const orgName = computed(() => scope.value === 'external'
  ? '外部发音人组'
  : db.orgs.find((o) => o.code === session.orgCode)?.name || '当前组织')

const list = computed(() => {
  let rows = db.members
  if (tab.value === 'active') rows = rows.filter((m) => m.status === '活跃')
  else rows = rows.filter((m) => m.status === '停用')
  if (keyword.value) rows = rows.filter((m) => m.name.includes(keyword.value) || m.account.includes(keyword.value))
  if (idKeyword.value) rows = rows.filter((m) => String(m.id).includes(idKeyword.value))
  return rows
})

const activeCount = computed(() => db.members.filter((m) => m.status === '活跃').length)
const disabledCount = computed(() => db.members.filter((m) => m.status === '停用').length)

async function refresh() {
  try {
    await Promise.all([loadOrgMembers('', scope.value), loadOrgs()])
  } catch (e) {
    toast((e as Error).message || '成员加载失败', 'err')
  }
}

function changeScope(next: 'internal' | 'external') {
  if (scope.value === next) return
  scope.value = next
  treeSelected.value = 'all'
  refresh()
}

async function toggleStatus(m: any) {
  const next = m.status === '活跃' ? 'disabled' : 'active'
  try {
    await vendorApi.updateOrgMember(m.id, { status: next })
    toast(next === 'active' ? '已启用成员' : '已停用成员', 'ok')
    await refresh()
    tab.value = next === 'active' ? 'active' : 'disabled'
  } catch (e) {
    toast((e as Error).message || '操作失败', 'err')
  }
}

/* ---- G6：新增 / 删除成员 ---- */
const showAdd = ref(false)
const saving = ref(false)
const teams = ref<any[]>([])
const form = ref({ name: '', username: '', phone: '', role: 'annotator', teamId: null as number | null })

const roleOptions = [
  { value: 'annotator', label: '标注员' },
  { value: 'reviewer', label: '质检员' },
  { value: 'acceptor', label: '验收员' },
  { value: 'project_manager', label: '项目经理' },
  { value: 'tenant_admin', label: '租户管理员' }
]

async function openAdd() {
  form.value = { name: '', username: '', phone: '', role: 'annotator', teamId: null }
  showAdd.value = true
  try {
    const { teams: list } = await vendorApi.teams()
    teams.value = list
  } catch {
    teams.value = []
  }
}

async function submitAdd() {
  if (!form.value.name.trim() || !form.value.username.trim()) {
    toast('请填写姓名与账号', 'err')
    return
  }
  saving.value = true
  try {
    const resp = await vendorApi.createOrgMember({ ...form.value })
    toast(resp.defaultPassword ? `成员已创建，初始密码 ${resp.defaultPassword}` : '成员资料已更新', 'ok')
    showAdd.value = false
    await refresh()
  } catch (e) {
    toast((e as Error).message || '创建失败', 'err')
  } finally {
    saving.value = false
  }
}

async function removeMember(m: any) {
  const ok = window.confirm(`确认移除成员「${m.name}」？其历史标注会保留。`)
  if (!ok) return
  try {
    await vendorApi.deleteOrgMember(m.id)
    toast('成员已移除', 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '移除失败', 'err')
  }
}

onMounted(refresh)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>成员管理</h1>
      <span class="sub">查看当前组织及所有下级组织的成员</span>
      <button v-if="scope === 'internal'" class="btn primary" @click="openAdd">
        <Icon name="plus" :size="13" color="#fff" />新增成员
      </button>
    </div>

    <div class="member-scope-tabs">
      <button :class="{ on: scope === 'internal' }" @click="changeScope('internal')">内部成员</button>
      <button :class="{ on: scope === 'external' }" @click="changeScope('external')">外部发音人</button>
    </div>

    <div class="two-col">
      <div class="card side-card">
        <div class="card-head"><Icon name="users" :size="14" color="#4e5969" />组织结构<span class="spacer"></span><Icon name="chevronLeft" :size="12" color="#8a919f" /></div>
        <div class="tree">
          <div class="tree-item" :class="{ active: treeSelected === 'all' }" @click="treeSelected = 'all'">
            <span class="tree-icon"><Icon name="users" :size="13" :color="treeSelected === 'all' ? '#1677ff' : '#8a919f'" /></span>
            <span>全部成员</span>
            <span class="count">({{ db.members.length }})</span>
          </div>
          <div class="tree-item" :class="{ active: treeSelected === 'org' }" style="padding-left: 24px" @click="treeSelected = 'org'">
            <span class="tree-icon"><Icon name="home" :size="13" :color="treeSelected === 'org' ? '#1677ff' : '#8a919f'" /></span>
            <span>杭州春客</span>
            <span class="count">({{ db.members.length }})</span>
          </div>
          <div class="tree-item" :class="{ active: scope === 'external' }" style="padding-left: 24px" @click="changeScope('external')">
            <span class="tree-icon"><Icon name="users" :size="13" :color="scope === 'external' ? '#1677ff' : '#8a919f'" /></span>
            <span>外部发音人</span>
            <span class="count">({{ scope === 'external' ? db.members.length : 0 }})</span>
          </div>
        </div>
      </div>

      <div class="card right-card">
        <div class="mc-top">
          <div class="sel-label">选中组织：<b>{{ scope === 'external' ? '外部发音人' : treeSelected === 'all' ? '全部成员' : orgName }}</b> <span class="muted">({{ tab === 'active' ? activeCount : disabledCount }})</span></div>
          <div class="spacer"></div>
          <div class="search-box">
            <Icon name="search" :size="13" color="#8a919f" />
            <input v-model="keyword" placeholder="搜索昵称或账号 ID..." />
          </div>
          <div class="search-box wide">
            <Icon name="search" :size="13" color="#8a919f" />
            <input v-model="idKeyword" placeholder="按成员 ID（annotator_id）搜" />
          </div>
        </div>

        <div class="mc-tabs">
          <div class="pill-tabs">
            <div :class="{ on: tab === 'active' }" @click="tab = 'active'">活跃账号</div>
            <div :class="{ on: tab === 'disabled' }" @click="tab = 'disabled'">停用</div>
          </div>
        </div>

        <table class="table">
          <thead>
            <tr>
              <th>ID</th>
              <th>昵称</th>
              <th>联系方式</th>
              <th>所属组织</th>
              <th>角色</th>
              <th>语种全量录音时长</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in list" :key="m.id">
              <td>{{ m.id }}</td>
              <td>{{ m.name }}</td>
              <td class="muted ell" :title="m.phone">{{ m.phone }}</td>
              <td class="muted ell" :title="orgName">{{ orgName }}</td>
              <td>{{ m.orgRole }}</td>
              <td class="muted">{{ m.recording }}</td>
              <td><span class="tag green dot">{{ m.status }}</span></td>
              <td v-if="scope === 'internal'" class="ops">
                <button class="btn ghost sm" :title="m.status === '活跃' ? '停用成员' : '启用成员'" @click="toggleStatus(m)">
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
                    <rect x="3.5" y="7" width="9" height="6.5" rx="1" />
                    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
                  </svg>
                </button>
                <button class="btn ghost sm" title="查看任务" @click="toast('查看任务：' + m.name, 'info')">
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
                    <path d="M2 4.5h4l1.2 1.5H14v6.5H2z" />
                  </svg>
                </button>
                <button class="btn ghost sm danger" title="移除成员" @click="removeMember(m)">
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
                    <path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M4.5 4.5l.6 8h5.8l.6-8" />
                  </svg>
                </button>
                <button class="btn ghost sm" title="成员详情" @click="toast('成员详情：' + m.name, 'info')">
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
                    <circle cx="8" cy="5.5" r="2.3" />
                    <path d="M3.5 13c.6-2.4 2.3-3.6 4.5-3.6s3.9 1.2 4.5 3.6" />
                  </svg>
                </button>
              </td>
              <td v-else class="muted">仅查看</td>
            </tr>
            <tr v-if="!list.length">
              <td colspan="8"><div class="empty">没有符合条件的成员</div></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <Modal v-if="showAdd" title="新增成员" @close="showAdd = false">
      <div class="field">
        <label>姓名 <span class="req">*</span></label>
        <input v-model="form.name" class="input" placeholder="成员姓名" />
      </div>
      <div class="field">
        <label>账号 <span class="req">*</span></label>
        <input v-model="form.username" class="input" placeholder="登录账号（已存在时补充资料）" />
      </div>
      <div class="field">
        <label>手机号</label>
        <input v-model="form.phone" class="input" placeholder="选填" />
      </div>
      <div class="field">
        <label>平台角色</label>
        <select v-model="form.role" class="select">
          <option v-for="r in roleOptions" :key="r.value" :value="r.value">{{ r.label }}</option>
        </select>
      </div>
      <div class="field">
        <label>部门</label>
        <select v-model="form.teamId" class="select">
          <option :value="null">未分组</option>
          <option v-for="t in teams" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
      </div>
      <template #foot>
        <button class="btn" @click="showAdd = false">取消</button>
        <button class="btn primary" :disabled="saving" @click="submitAdd">创建</button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.member-scope-tabs { display: flex; gap: 4px; margin-bottom: 14px; padding: 4px; width: fit-content; border-radius: 8px; background: #f2f3f5; }
.member-scope-tabs button { height: 30px; padding: 0 14px; border: none; border-radius: 6px; background: transparent; color: var(--ink-3); font: inherit; cursor: pointer; }
.member-scope-tabs button.on { background: #fff; color: var(--ink-1); box-shadow: 0 1px 2px rgba(0,0,0,.06); }
.two-col { display: grid; grid-template-columns: 184px minmax(0, 1fr); gap: 16px; align-items: stretch; }
.side-card { min-height: 0; }
.right-card { display: flex; flex-direction: column; min-width: 0; }
.mc-top { display: flex; align-items: center; gap: 10px; padding: 14px 16px 4px; flex-wrap: wrap; }
.sel-label { font-size: 12px; color: var(--ink-3); }
.sel-label b { color: var(--ink-1); font-weight: 600; }
.mc-top .spacer { flex: 1; }
.search-box { display: flex; align-items: center; gap: 6px; border: 1px solid var(--line-strong); border-radius: 4px; height: 28px; padding: 0 8px; color: var(--ink-3); }
.search-box input { border: none; outline: none; font-size: 12px; width: 130px; font-family: inherit; background: transparent; }
.search-box input::placeholder { color: var(--ink-4); }
.search-box.wide input { width: 196px; }
.mc-tabs { padding: 6px 16px 10px; }
.mc-tabs .pill-tabs > div { padding: 4px 12px; font-size: 12px; }
.right-card .table { border-top: 1px solid var(--line); }
.right-card .table th { padding: 9px 8px; white-space: nowrap; }
.right-card .table td { padding: 10px 8px; white-space: nowrap; }
.right-card .table th:first-child, .right-card .table td:first-child { padding-left: 16px; }
.ell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.right-card .table td.ell { max-width: 78px; }
.ops { white-space: nowrap; }
.ops .btn { padding: 0 4px; margin-right: 2px; }
.ops svg { display: block; }
.btn.ghost.sm.danger { color: var(--danger); }
.req { color: var(--danger); }
.field { margin-bottom: 12px; }
.field label { display: block; font-size: 12px; color: var(--ink-3); margin-bottom: 4px; }
.field .input, .field .select { width: 100%; }
</style>
