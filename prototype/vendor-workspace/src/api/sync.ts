/* 把后端真实数据灌入原型使用的 reactive db，页面仍按原有方式读取。 */
import { db } from '@/api/state'
import type { ReworkItem, Task } from '@/api/types'
import { vendorApi } from './vendor'

const STATUS_MAP: Record<string, string> = {
  pending: '待领取',
  annotating: '标注中',
  submitted: '待质检',
  review: '质检中',
  review_done: '待质检',
  done: '已通过',
  appeal: '待质检',
  paused: '待领取',
  ended: '已结束'
}

export function toTask(t: any): Task {
  const rework = Boolean(t.rework) || (t.reworkCount || 0) > 0
  const status = t.statusKey === 'annotating' && rework ? '已退回' : STATUS_MAP[t.statusKey] || t.statusLabel || t.status
  return {
    id: t.id,
    externalId: t.externalId || '',
    projectId: t.projectId,
    duration: t.duration || 0,
    segments: [],
    status: status as Task['status'],
    statusKey: t.statusKey || t.status,
    assignee: t.assignee?.name || '',
    qcNode: t.reviewer?.name || t.qcNode || '',
    submittedAt: t.submittedAt || undefined,
    updatedAt: t.updatedAt || undefined,
    rework,
    reworkCount: t.reworkCount || 0,
    progress: t.progress || 0,
    name: t.name || '',
    mediaUrl: t.mediaUrl || '',
    recordingDevice: t.recordingDevice || '',
    speakerGender: t.speakerGender || '',
    speakerAge: t.speakerAge || '',
    speakerCity: t.speakerCity || '',
    topic: t.topic || '',
    scene: t.scene || ''
  }
}

export function toProject(p: any) {
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    type: p.type || '',
    lang: p.lang || '普通话',
    status: p.status,
    targetHours: p.targetHours || 0,
    allocatedHours: p.allocatedHours || 0,
    planHours: p.planHours || 0,
    planAssigned: p.planAssigned || 0,
    createdAt: p.createdAt || '',
    owner: p.owner || '',
    subOrgs: (p.subOrgs || []).map((s: any) => ({ ...s, at: s.at || s.createdAt || '' })),
    counts: {
      total: p.counts?.total || 0,
      pending: p.counts?.pending || 0,
      doing: p.counts?.doing || 0,
      draft: p.counts?.draft || 0,
      done: p.counts?.done || 0
    }
  }
}

function replaceProjectTasks(pid: number, tasks: any[]) {
  const rest = db.tasks.filter((t) => t.projectId !== pid)
  db.tasks.splice(0, db.tasks.length, ...rest, ...tasks.map(toTask))
}

/** 项目列表 */
export async function loadProjects() {
  const { projects } = await vendorApi.projects()
  db.projects.splice(0, db.projects.length, ...projects.map(toProject))
  return db.projects
}

/** 项目详情 + 任务列表（默认全部状态） */
export async function loadProject(pid: number) {
  const [{ project }, { tasks }] = await Promise.all([
    vendorApi.project(pid),
    vendorApi.projectTasks(pid)
  ])
  const mapped = toProject(project)
  const idx = db.projects.findIndex((p) => p.id === pid)
  if (idx >= 0) Object.assign(db.projects[idx], mapped)
  else db.projects.push(mapped as any)
  replaceProjectTasks(pid, tasks)
  return mapped
}

export async function loadProjectTasks(pid: number, scope = '', status = '') {
  const { tasks } = await vendorApi.projectTasks(pid, scope, status)
  replaceProjectTasks(pid, tasks)
  return db.tasks.filter((t) => t.projectId === pid)
}

export async function loadQcQueue(pid: number) {
  const { tasks } = await vendorApi.qcQueue(pid)
  return tasks.map((t) => ({ ...toTask(t), ...t }))
}

export async function loadRework(pid: number, scope = '') {
  const { items } = await vendorApi.reworkEvents(pid, scope)
  const mapped: ReworkItem[] = items.map((r) => ({
    taskId: r.taskId,
    method: r.method,
    reason: r.reason,
    times: r.times,
    annotator: r.annotator,
    status: r.status as ReworkItem['status'],
    updatedAt: r.updatedAt || ''
  }))
  db.reworkItems.splice(0, db.reworkItems.length, ...mapped)
  return db.reworkItems
}

export async function loadDeliveries(pid: number) {
  const { batches, nodes } = await vendorApi.deliveries(pid)
  const restB = db.batches.filter((b: any) => b.projectId !== pid)
  const restN = db.nodes.filter((n: any) => n.projectId !== pid)
  db.batches.splice(0, db.batches.length, ...restB, ...batches.map((b) => ({
    id: b.code,
    batchId: b.id,
    projectId: b.projectId,
    name: b.name,
    tasks: b.tasks,
    hours: b.hours,
    status: b.status,
    acceptor: b.acceptor,
    createdAt: b.createdAt
  })))
  db.nodes.splice(0, db.nodes.length, ...restN, ...nodes.map((n) => ({
    id: `N${n.id}`,
    nodeId: n.id,
    batch: n.batchCode,
    batchId: n.batchId,
    projectId: n.projectId,
    name: n.name,
    tasks: n.tasks,
    hours: n.hours,
    accuracy: n.accuracy,
    cer: n.cer,
    status: n.status,
    statusKey: n.statusKey,
    acceptorId: n.acceptorId ?? null,
    acceptor: n.acceptor,
    updatedAt: n.createdAt
  })))
  return { batches: db.batches, nodes: db.nodes }
}

export async function loadProjectMembers(pid: number) {
  const { members } = await vendorApi.projectMembers(pid)
  db.members.splice(0, db.members.length, ...members.map((m) => ({
    id: m.id,
    name: m.name,
    account: m.account,
    phone: m.phone || '',
    role: m.roleLabel || m.role,
    roleCode: m.role,
    orgRole: m.orgRoleLabel || m.orgRole,
    orgRoleCode: m.orgRole,
    dept: m.dept || '',
    subOrg: m.subOrg || '',
    status: m.status,
    joinedAt: m.joinedAt,
    tasks: m.tasks,
    recording: m.recording || ''
  })))
  return db.members
}

export async function loadOrgMembers(keyword = '', scope = '') {
  const { members } = await vendorApi.orgMembers(keyword, scope)
  db.members.splice(0, db.members.length, ...members.map((m) => ({
    id: m.id,
    name: m.name,
    account: m.account,
    phone: m.phone || '',
    role: m.roleLabel || m.role,
    roleCode: m.role,
    orgRole: m.orgRole,
    dept: m.dept || '',
    subOrg: m.subOrg || '',
    status: m.status,
    joinedAt: m.joinedAt,
    tasks: m.tasks,
    recording: m.recording || ''
  })))
  return db.members
}

export async function loadInvitations() {
  const { invitations } = await vendorApi.invitations()
  db.invitations.splice(0, db.invitations.length, ...invitations)
  const { invitations: pending } = await vendorApi.invitations({ mode: 'approval', status: 'pending' })
  db.approvals.splice(0, db.approvals.length, ...pending)
  return db.invitations
}

export async function loadPermissions() {
  const { roles, permissions } = await vendorApi.permissions()
  db.roleNames.splice(0, db.roleNames.length, ...roles)
  db.permissions.splice(0, db.permissions.length, ...permissions)
  return db.permissions
}

export async function loadOrgs() {
  const { orgs: list } = await vendorApi.orgs()
  db.orgs.splice(0, db.orgs.length, ...list.map((o) => ({
    code: o.code,
    name: o.name,
    role: o.role,
    vendor: o.vendor,
    members: o.members
  })))
  return db.orgs
}


/** P4：可转分配的子组织候选 */
export async function loadSubOrgCandidates(keyword = '') {
  const { orgs } = await vendorApi.subOrgCandidates(keyword)
  return orgs
}

/** P4：项目的分配记录 */
export async function loadSubOrgs(pid: number) {
  const { subOrgs } = await vendorApi.projectSubOrgs(pid)
  return subOrgs.map((s: any) => ({ ...s, at: s.at || s.createdAt || '' }))
}

/** P4：组织部门列表 */
export async function loadTeams() {
  const { teams } = await vendorApi.teams()
  return teams
}
