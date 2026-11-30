<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { db } from '@/api/state'
import { vendorApi } from '@/api/vendor'
import { loadPermissions } from '@/api/sync'
import { toast } from '@/composables/toast'

const highlight = ref('组织管理员')
const dirty = ref<{ role: string; code: string; allowed: boolean }[]>([])
const saving = ref(false)

async function refresh() {
  try {
    await loadPermissions()
    if (!db.roleNames.includes(highlight.value)) highlight.value = db.roleNames[0] || ''
  } catch (e) {
    toast((e as Error).message || '权限矩阵加载失败', 'err')
  }
}

function toggle(row: any, role: string) {
  row.roles[role] = !row.roles[role]
  const idx = dirty.value.findIndex((d) => d.role === role && d.code === row.code)
  const payload = { role, code: row.code, allowed: Boolean(row.roles[role]) }
  if (idx >= 0) dirty.value.splice(idx, 1, payload)
  else dirty.value.push(payload)
}

async function save() {
  if (!dirty.value.length) {
    toast('没有修改需要保存', 'info')
    return
  }
  saving.value = true
  try {
    await vendorApi.savePermissions(dirty.value)
    dirty.value = []
    toast('权限矩阵已保存', 'ok')
  } catch (e) {
    toast((e as Error).message || '保存失败', 'err')
  } finally {
    saving.value = false
  }
}

onMounted(refresh)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>权限矩阵</h1>
      <span class="sub">{{ db.permissions.length }} 个权限点 × {{ db.roleNames.length }} 个角色（平台组权限在供应商侧为空）</span>
      <div class="spacer"></div>
      <select v-model="highlight" class="select">
        <option v-for="r in db.roleNames" :key="r">{{ r }}</option>
      </select>
      <button class="btn primary" :disabled="saving || !dirty.length" @click="save">保存修改</button>
    </div>

    <div class="panel" style="overflow: auto">
      <table class="table perm">
        <thead>
          <tr>
            <th style="width: 90px">分组</th>
            <th style="width: 210px">权限点</th>
            <th v-for="r in db.roleNames" :key="r" :class="{ hl: r === highlight }">{{ r }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in db.permissions" :key="p.code">
            <td class="muted">{{ p.group }}</td>
            <td>
              <div>{{ p.label }}</div>
              <div class="mono muted" style="font-size: 11px">{{ p.code }}</div>
            </td>
            <td
              v-for="r in db.roleNames"
              :key="r"
              :class="{ hl: r === highlight }"
              style="text-align: center; cursor: pointer"
              @click="toggle(p, r)"
            >
              <span v-if="p.roles[r]" class="yes">✓</span>
              <span v-else class="no">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="muted" style="margin-top: 10px; font-size: 12px">
      点击单元格可切换权限（仅组织管理员可保存）。组织管理员拥有全部组织内权限；项目经理可管理项目与任务分配；标注员 / 质检员 / 验收员仅拥有对应作业权限。
    </div>
  </div>
</template>

<style scoped>
.perm th.hl, .perm td.hl { background: #fff7f6; }
.perm thead th { position: sticky; top: 0; z-index: 1; }
.yes { color: var(--success); font-weight: 700; }
.no { color: var(--ink-4); }
</style>
