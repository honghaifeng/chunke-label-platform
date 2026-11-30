/* 供应商工作台的前端数据仓库。
 *
 * 这里不再持有任何演示数据：所有数组初始为空，由 `src/api/sync.ts` 在页面挂载时
 * 从 `/api/vendor` 拉取并写入。页面因此保持原有的 `db.xxx` 读取方式，但数据来源
 * 完全是真实后端。纯展示函数从 `@/utils/format` 透出，避免页面改动过大。
 */
import { reactive } from 'vue'
import type {
  Batch, DeliveryNode, Member, Mistake, Org, PermissionRow, Project, QualityRecord, ReworkItem, Task
} from './types'

export const db = reactive({
  orgs: [] as Org[],
  projects: [] as Project[],
  tasks: [] as Task[],
  reworkItems: [] as ReworkItem[],
  batches: [] as Batch[],
  nodes: [] as DeliveryNode[],
  members: [] as Member[],
  mistakes: [] as Mistake[],
  permissions: [] as PermissionRow[],
  roleNames: [] as string[],
  qualityRecords: [] as QualityRecord[],
  invalidReasons: [] as string[],
  invitations: [] as any[],
  approvals: [] as any[]
})

export function projectById(id: number) {
  return db.projects.find((p) => p.id === id)
}

export function taskById(id: number): Task | undefined {
  return db.tasks.find((t) => t.id === id)
}

export function myTasks(projectId: number) {
  return db.tasks.filter((t) => t.projectId === projectId && t.status === '标注中')
}

export function pendingTasks(projectId: number) {
  return db.tasks.filter((t) => t.projectId === projectId && t.status === '待领取')
}

export function qcPendingTasks(projectId: number) {
  return db.tasks.filter((t) => t.projectId === projectId && (t.status === '待质检' || t.status === '质检中'))
}

export { fmtDuration, fmtTime, mulberry32, segmentStats, taskStatusTag } from '@/utils/format'
