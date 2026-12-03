/* 供应商工作台领域模型：字段命名与后端 /api/vendor 的 camelCase 输出保持一致。 */

export interface Org {
  code: string
  name: string
  role: string
  vendor: boolean
  members: number
}

export interface Project {
  id: number
  code: string
  name: string
  type: string
  lang: string
  status: '进行中' | '已结束' | '已暂停'
  targetHours: number
  allocatedHours: number
  planHours?: number
  planAssigned?: number
  createdAt: string
  owner: string
  subOrgs: { name: string; hours: number; at: string; status: string }[]
  counts: { total: number; pending: number; doing: number; draft: number; done: number }
}

export type SegmentStatus = 'pending' | 'draft' | 'done' | 'passed' | 'rejected'

export interface Segment {
  id: number
  idx: number
  start: number
  end: number
  speaker: string
  status: SegmentStatus
  text: string
  qcNote?: string
  easy: boolean
}

export interface Task {
  id: number
  externalId?: string
  projectId: number
  duration: number
  segments: Segment[]
  status: '待领取' | '标注中' | '待质检' | '质检中' | '已通过' | '已退回'
  statusKey?: string
  assignee: string
  qcNode: string
  submittedAt?: string
  updatedAt?: string
  rework?: boolean
  reworkCount?: number
  progress?: number
  name?: string
  mediaUrl?: string
  recordingDevice?: string
  speakerGender?: string
  speakerAge?: string
  speakerCity?: string
  topic?: string
  scene?: string
}

export interface ReworkItem {
  taskId: number
  method: '单条返修' | '整体返修'
  reason: string
  times: number
  annotator: string
  status: '待返修' | '返修中' | '已完成'
  updatedAt: string
}

export interface Batch {
  id: string
  batchId?: number
  projectId: number
  name: string
  tasks: number
  hours: number
  status: string
  acceptor: string
  createdAt: string
}

export interface DeliveryNode {
  id: string
  nodeId?: number
  batch?: string
  batchId?: number
  projectId: number
  name: string
  tasks: number
  hours: number
  accuracy: number
  cer: number
  status: string
  acceptor: string
  updatedAt: string
}

export interface Member {
  id: number
  name: string
  account: string
  phone: string
  role: string
  roleCode?: string
  orgRole: string
  orgRoleCode?: string
  dept: string
  subOrg: string
  status: '活跃' | '停用'
  joinedAt: string
  tasks: number
  recording: string
}

export interface Mistake {
  id: number
  taskId: number
  annotator: string
  type: string
  desc: string
  createdAt: string
  status: '待学习' | '已学习'
}

export interface PermissionRow {
  group: string
  code: string
  label: string
  roles: Record<string, boolean>
}

export interface QualityRecord {
  taskId: number
  annotator: string
  ai: '通过' | '不通过'
  issues: number
  text: string
  qcAt: string
}

/** 质检驳回错误类型：与后端 flow.ERROR_TYPES 保持一致。 */
export const ERROR_TYPES = ['漏标', '错标', '框选偏差', '标签错误', '属性错误', '其他'] as const
