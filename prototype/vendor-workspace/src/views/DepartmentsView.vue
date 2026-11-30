<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { vendorApi } from '@/api/vendor'
import { loadTeams } from '@/api/sync'
import { toast } from '@/composables/toast'
import Icon from '@/components/Icon.vue'

const teams = ref<any[]>([])
const members = ref<any[]>([])
const name = ref('')
const active = ref<number | null>(null)
const saving = ref(false)

async function load() {
  try {
    const [ts, resp] = await Promise.all([loadTeams(), vendorApi.orgMembers()])
    teams.value = ts
    members.value = resp.members
    const keep = ts.find((t) => t.id === active.value)
    active.value = keep ? keep.id : (ts[0]?.id ?? null)
  } catch (e) {
    toast((e as Error).message || '部门加载失败', 'err')
  }
}

onMounted(load)

const current = computed(() => teams.value.find((t) => t.id === active.value) || null)
const activeMembers = computed(() =>
  current.value ? members.value.filter((m) => m.dept === current.value!.name) : []
)

async function add() {
  const v = name.value.trim()
  if (!v) return
  if (teams.value.some((t) => t.name === v)) return toast('部门已存在', 'err')
  saving.value = true
  try {
    const { team } = await vendorApi.createTeam({ name: v })
    toast('部门已创建', 'ok')
    name.value = ''
    active.value = team.id
    await load()
  } catch (e) {
    toast((e as Error).message || '创建失败', 'err')
  } finally {
    saving.value = false
  }
}

async function remove(t: any) {
  const ok = window.confirm(`确认停用部门「${t.name}」？成员将回到未分组。`)
  if (!ok) return
  try {
    await vendorApi.deleteTeam(t.id)
    toast('部门已停用', 'ok')
    await load()
  } catch (e) {
    toast((e as Error).message || '删除失败', 'err')
  }
}

async function move(m: any, ev: Event) {
  const value = (ev.target as HTMLSelectElement).value
  try {
    await vendorApi.updateOrgMember(m.id, { teamId: value ? Number(value) : null })
    toast('成员部门已更新', 'ok')
    await load()
  } catch (e) {
    toast((e as Error).message || '调整失败', 'err')
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>部门管理</h1>
      <span class="sub">管理组织的部门结构与层级关系</span>
    </div>

    <div class="layout">
      <div class="panel">
        <div class="panel-head">
          <Icon name="folder" :size="15" color="#94a3b8" />
          <h2>部门结构</h2>
        </div>
        <div class="tree">
          <div
            v-for="d in teams"
            :key="d.id"
            class="tree-item"
            :class="{ active: active === d.id }"
            @click="active = d.id"
          >
            <Icon name="folder" :size="14" color="#94a3b8" />
            <span>{{ d.name }}</span>
            <span class="count">{{ d.members }}</span>
          </div>
          <div v-if="!teams.length" class="tree-empty">
            <div class="empty-ico"><Icon name="folder" :size="22" color="#60a5fa" /></div>
            <p class="t1">暂无部门</p>
            <p class="t2">使用下方输入框创建第一个部门。</p>
          </div>
        </div>
        <div class="create-bar">
          <input v-model="name" class="input" placeholder="新部门名称" @keydown.enter.prevent="add" />
          <button class="btn primary" :disabled="saving" @click="add">添加</button>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <Icon name="users" :size="15" color="#94a3b8" />
          <h2>{{ current ? current.name : '成员列表' }}</h2>
          <span v-if="current" class="team-meta">
            负责人 {{ current.leader || '未设置' }} · {{ current.members }} 人
          </span>
          <span class="spacer"></span>
          <button v-if="current" class="danger-link" @click="remove(current)">停用部门</button>
        </div>
        <div v-if="!current" class="empty">
          <div class="empty-ico"><Icon name="clipboard" :size="22" color="#94a3b8" /></div>
          <p class="empty-title">请从左侧选择部门</p>
        </div>
        <table v-else class="table">
          <thead>
            <tr><th>成员</th><th>角色</th><th>子组织</th><th>部门</th><th>状态</th></tr>
          </thead>
          <tbody>
            <tr v-for="m in activeMembers" :key="m.id">
              <td>{{ m.name }}</td>
              <td>{{ m.role }}</td>
              <td>{{ m.subOrg || '—' }}</td>
              <td>
                <select class="dept-select" :value="m.dept" @change="move(m, $event)">
                  <option value="">未分组</option>
                  <option v-for="t in teams" :key="t.id" :value="t.name">{{ t.name }}</option>
                </select>
              </td>
              <td><span class="tag green dot">{{ m.status }}</span></td>
            </tr>
            <tr v-if="!activeMembers.length">
              <td colspan="5" class="row-empty">该部门暂无成员，可在成员管理中调整</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.layout { display: grid; grid-template-columns: 340px 1fr; gap: 16px; align-items: stretch; }
.tree { min-height: 228px; }
.tree-item { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px; font-size: 14px; color: var(--ink-2); cursor: pointer; }
.tree-item:hover { background: #f8fafc; }
.tree-item.active { background: var(--primary-weak); color: var(--primary); }
.tree-item .count { margin-left: auto; font-size: 12px; color: var(--ink-3); }
.tree-empty { padding: 22px 12px 28px; text-align: center; }
.empty-ico { width: 48px; height: 48px; margin: 0 auto 12px; border-radius: 12px; background: #eff6ff; display: grid; place-items: center; }
.t1 { font-size: 14px; font-weight: 600; color: var(--ink-1); margin: 0 0 6px; }
.t2 { font-size: 12px; color: var(--ink-3); margin: 0; }
.create-bar { display: flex; gap: 8px; padding: 12px 14px; border-top: 1px solid var(--line); }
.create-bar .input { flex: 1; }
.panel-head { display: flex; align-items: center; gap: 8px; }
.panel-head .spacer { flex: 1; }
.team-meta { font-size: 12px; color: var(--ink-3); }
.danger-link { border: none; background: transparent; color: #dc2626; font-size: 12px; font-family: inherit; cursor: pointer; }
.danger-link:hover { text-decoration: underline; }
.dept-select { height: 26px; border: 1px solid var(--line-strong); border-radius: 4px; font-size: 12px; font-family: inherit; background: #fff; }
.row-empty { padding: 40px 0; text-align: center; color: var(--ink-3); font-size: 13px; }
.empty { min-height: 290px; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
.empty-title { font-size: 14px; color: var(--ink-3); margin: 0; }
@media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }
</style>
