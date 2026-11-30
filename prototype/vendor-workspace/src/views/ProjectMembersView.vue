<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { db, projectById } from '@/api/state'
import { loadProjectMembers } from '@/api/sync'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'
import Icon from '@/components/Icon.vue'

const route = useRoute()
const pid = computed(() => Number(route.params.pid || 0))
const project = computed(() => projectById(pid.value))
const tab = ref<'list' | 'qc'>('list')
const role = ref('全部角色')
const keyword = ref('')

const ROLE_MAP: Record<string, string> = {
  标注员: 'annotator', 质检员: 'reviewer', 项目管理员: 'manager', 验收员: 'acceptor', 只读: 'viewer'
}

const members = computed(() => db.members)
const rows = computed(() =>
  members.value.filter(
    (m: any) =>
      (role.value === '全部角色' || m.orgRole === role.value) &&
      (!keyword.value || m.name.includes(keyword.value.trim()))
  )
)

async function refresh() {
  try {
    await loadProjectMembers(pid.value)
  } catch (e) {
    toast((e as Error).message || '成员加载失败', 'err')
  }
}

async function addMember() {
  const account = window.prompt('请输入已存在的成员账号（如 wangmin）')
  if (!account) return
  const roleName = window.prompt('项目角色：标注员 / 质检员 / 项目管理员 / 验收员', '标注员')
  const code = ROLE_MAP[roleName || '']
  if (!code) {
    toast('角色不合法', 'err')
    return
  }
  try {
    await vendorApi.addProjectMember(pid.value, { username: account.trim(), role: code })
    toast('成员已加入项目', 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '添加失败', 'err')
  }
}

async function changeRole(m: any) {
  const roleName = window.prompt('修改项目角色：标注员 / 质检员 / 项目管理员 / 验收员', m.orgRole)
  const code = ROLE_MAP[roleName || '']
  if (!code) return
  try {
    await vendorApi.updateProjectMember(pid.value, m.id, code)
    toast('角色已更新', 'ok')
    await refresh()
  } catch (e) {
    toast((e as Error).message || '更新失败', 'err')
  }
}

async function removeMember(m: any) {
  if (!window.confirm(`确认将 ${m.name} 移出项目？`)) return
  try {
    await vendorApi.removeProjectMember(pid.value, m.id)
    toast('已移出项目', 'ok')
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
      <h1>{{ project?.name || '项目' }} · 成员管理</h1>
      <span class="sub">管理项目中的标注员、质检员和项目管理员</span>
    </div>

    <div class="page-body">
      <div class="seg">
        <button :class="{ on: tab === 'list' }" @click="tab = 'list'">成员列表</button>
        <button :class="{ on: tab === 'qc' }" @click="tab = 'qc'">质检对象分配</button>
      </div>

      <template v-if="tab === 'list'">
        <div class="filter-bar">
          <div class="sel-wrap">
            <select v-model="role">
              <option>全部角色</option>
              <option>标注员</option>
              <option>质检员</option>
              <option>项目管理员</option>
            </select>
            <Icon name="caretUpDown" :size="13" color="#9ca3af" />
          </div>
          <div class="search">
            <Icon name="search" :size="14" color="#9ca3af" />
            <input v-model="keyword" placeholder="搜索成员..." />
          </div>
          <div class="spacer"></div>
          <span class="muted small">共 {{ rows.length }} 名成员</span>
          <button class="btn primary add-btn" @click="addMember">
            <Icon name="plus" :size="12" color="#fff" />添加成员
          </button>
        </div>

        <div class="panel member-card">
          <table class="table member-table">
            <thead><tr><th style="width: 169px">昵称</th><th style="width: 136px">账号</th><th style="width: 308px">角色</th><th>加入时间</th><th style="width: 190px; text-align: right">操作</th></tr></thead>
            <tbody>
              <tr v-for="m in rows" :key="m.id">
                <td>{{ m.name }}</td>
                <td class="muted">{{ m.account }}</td>
                <td>
                  <span class="role" :class="m.orgRole === '标注员' ? 'green' : 'orange'">{{ m.orgRole }}</span>
                  <span v-if="m.role" class="muted" style="font-size: 12px">{{ m.role }}</span>
                </td>
                <td class="joined">{{ m.joinedAt }}</td>
                <td style="text-align: right">
                  <button class="btn sm ghost" @click="changeRole(m)">改角色</button>
                  <button class="btn sm ghost" style="color: var(--danger)" @click="removeMember(m)">移除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <div v-else class="panel">
        <div class="empty">
          <p class="empty-title">暂未分配质检对象</p>
          <p class="empty-sub">选择标注员与对应质检员后，质检对象分配关系会显示在这里。</p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page-body { padding: 8px 8px 0; }
.seg { margin: 0 0 24px; background: #f3f4f6; border-radius: 6px; }
.seg > button { height: 32px; padding: 0 12px; font-size: 14px; border-radius: 4.8px; }
.seg > button.on { background: #f9fafb; box-shadow: none; }
.filter-bar { display: flex; align-items: center; gap: 12px; margin-bottom: 29px; }
.sel-wrap {
  position: relative; display: flex; align-items: center; width: 160px; height: 32px; padding: 0 24px 0 10px;
  border: 1px solid var(--line); border-radius: 6px; background: #fff;
}
.sel-wrap select { flex: 1; min-width: 0; border: none; outline: none; background: transparent; appearance: none; font-size: 14px; font-family: inherit; }
.sel-wrap > svg { position: absolute; right: 7px; }
.search {
  display: flex; align-items: center; gap: 8px; width: 256px; height: 36px; padding: 0 10px;
  border: 1px solid var(--line); border-radius: 6px; background: #fff;
}
.search input { flex: 1; min-width: 0; border: none; outline: none; font-size: 14px; font-family: inherit; background: transparent; }
.spacer { flex: 1; }
.small { font-size: 12.8px; }
.add-btn { height: 28px; padding: 0 10px; font-size: 12.8px; }
.role { display: inline-flex; align-items: center; height: 22px; margin-right: 6px; padding: 0 8px; border-radius: 4px; font-size: 12px; font-weight: 500; }
.role.green { background: #ecfdf5; color: #059669; }
.role.orange { background: #fff7ed; color: #f59e0b; }
.member-card { border-radius: 8px; overflow: hidden; }
.member-table th { height: 44.5px; padding: 14px 24px; color: #6b7280; }
.member-table td { height: 65px; padding: 16px 24px; font-size: 14px; }
.joined { font-size: 12px; color: #6b7280; }
.more-btn { width: 32px; height: 32px; display: inline-grid; place-items: center; border: none; background: transparent; border-radius: 4.8px; cursor: pointer; }
.more-btn:hover { background: #f3f4f6; }
.empty { padding: 56px 16px 64px; text-align: center; }
.empty-title { font-size: 13px; color: var(--ink-2); margin: 0 0 4px; }
.empty-sub { font-size: 12px; color: var(--ink-3); margin: 0; }
</style>
