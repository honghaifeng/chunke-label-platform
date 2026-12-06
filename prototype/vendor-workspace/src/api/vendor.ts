/* 供应商工作台接口封装，字段与后端 /api/vendor 的 camelCase 输出一致。 */
import { http } from './client'

export interface ApiUser { id: number; username: string; name: string; role: string; roleLabel?: string }

export interface OverviewResp {
  user: ApiUser
  tenant: { id: number; code: string; name: string } | null
  org: { id: number; code: string; name: string; type: string } | null
  counts: { projects: number; myTasks: number; toReview: number; toAccept: number }
}

export interface OrgItem {
  id: number; code: string; name: string; type: string; vendor: boolean; role: string; members: number
}

export interface ShiyinImportResp { ok: boolean; created: number; skipped: number; problems: string[]; batch: string; deliveryBatchId: number | null }
export interface QianchengOptions {
  supplier: string; phase: '试录' | '正式'; dsDate: string; metaSuffix: string
  wavDialectPrefix: boolean; speakerIdUpper: boolean; noisyLabel: string; speakerSheet: boolean
}
export interface QianchengPreview {
  root: string
  totals: { audio: number; voiceSec: number; excluded: number }
  counties: Array<{ name: string; dir: string; audio: number; voiceSec: number; speakers: number }>
  excluded: Array<{ taskId: number; label: string; reasons: string[] }>
  sample: any
  files: string[]
}
export interface QianchengExport {
  id: number; jobId: number | null; status: 'building' | 'done' | 'failed' | 'voided'; options: QianchengOptions
  count: number; voiceSec: number; excluded: number; error: string; createdAt: string; createdBy: string
  voidedAt: string; downloadable: boolean
}

export const vendorApi = {
  overview: () => http.get<OverviewResp>('/api/vendor/overview'),
  orgs: () => http.get<{ orgs: OrgItem[] }>('/api/vendor/orgs'),

  projects: (status = '') => http.get<{ projects: any[] }>(`/api/vendor/projects${status ? `?status=${status}` : ''}`),
  project: (pid: number) => http.get<{ project: any }>(`/api/vendor/projects/${pid}`),
  projectTasks: (pid: number, scope = '', status = '') => {
    const q = new URLSearchParams()
    if (scope) q.set('scope', scope)
    if (status) q.set('status', status)
    const s = q.toString()
    return http.get<{ tasks: any[] }>(`/api/vendor/projects/${pid}/tasks${s ? `?${s}` : ''}`)
  },

  claim: (tid: number) => http.post<{ ok: boolean; task: any }>(`/api/vendor/tasks/${tid}/claim`),
  annotation: (tid: number) =>
    http.get<{
      task: any; annotation: any; segments: any[]
      reference?: { dialectText: string; standardText: string }
      checks?: QianchengChecks | null
      qcNote?: QcNote | null
    }>(`/api/vendor/tasks/${tid}/annotation`),
  /** extra.invalid：{reason, note} 标记无效；null 取消；不传不改 */
  saveAnnotation: (tid: number, segments: any[], extra: { invalid?: InvalidMark | null } = {}) =>
    http.put<{ ok: boolean; annotationId: number; savedAt: string; segments: any[]; checks?: QianchengChecks | null }>(
      `/api/vendor/tasks/${tid}/annotation`, { segments, ...extra }
    ),
  submitAnnotation: (tid: number, segments: any[], extra: { invalid?: InvalidMark | null } = {}) =>
    http.post<{ ok: boolean; status: string; statusLabel: string }>(
      `/api/vendor/tasks/${tid}/annotation/submit`, { segments, ...extra }
    ),

  qcQueue: (pid: number) => http.get<{ tasks: any[] }>(`/api/vendor/projects/${pid}/qc-queue`),
  segmentQc: (sid: number, body: { result: string; reason?: string; comment?: string }) =>
    http.post<{ ok: boolean; segment: any }>(`/api/vendor/segments/${sid}/qc`, body),
  submitQc: (tid: number, body: any) =>
    http.post<{ ok: boolean; result: string; status: string; statusLabel: string }>(
      `/api/vendor/tasks/${tid}/qc/submit`, body
    ),

  reworkEvents: (pid: number, scope = '', reason = '') => {
    const q = new URLSearchParams()
    if (scope) q.set('scope', scope)
    if (reason) q.set('reason', reason)
    const s = q.toString()
    return http.get<{ items: any[] }>(`/api/vendor/projects/${pid}/rework-events${s ? `?${s}` : ''}`)
  },
  assignRework: (tid: number, annotatorId: number) =>
    http.post<{ ok: boolean }>(`/api/vendor/rework/${tid}/assign`, { annotatorId }),

  deliveries: (pid: number) =>
    http.get<{ batches: any[]; nodes: any[] }>(`/api/vendor/projects/${pid}/deliveries`),
  createBatch: (pid: number, body: any) =>
    http.post<{ ok: boolean; id: number; code: string }>(`/api/vendor/projects/${pid}/deliveries/batches`, body),
  createNode: (pid: number, body: any) =>
    http.post<{ ok: boolean; id: number }>(`/api/vendor/projects/${pid}/deliveries/nodes`, body),
  submitBatch: (bid: number) =>
    http.post<{ ok: boolean; status: string; statusLabel: string }>(`/api/vendor/delivery-batches/${bid}/submit`),
  acceptBatch: (bid: number, body: { result: string; score?: number; comment?: string }) =>
    http.post<{ ok: boolean; status: string; statusLabel: string }>(`/api/vendor/deliveries/${bid}/accept`, body),

  projectMembers: (pid: number) => http.get<{ members: any[] }>(`/api/vendor/projects/${pid}/members`),
  addProjectMember: (pid: number, body: { userId?: number; username?: string; role: string }) =>
    http.post<{ ok: boolean; userId: number }>(`/api/vendor/projects/${pid}/members`, body),
  updateProjectMember: (pid: number, uid: number, role: string) =>
    http.patch<{ ok: boolean }>(`/api/vendor/projects/${pid}/members/${uid}`, { role }),
  removeProjectMember: (pid: number, uid: number) =>
    http.del<{ ok: boolean }>(`/api/vendor/projects/${pid}/members/${uid}`),

  orgMembers: (keyword = '', scope = '') =>
    http.get<{ members: any[] }>(`/api/vendor/org/members?${new URLSearchParams({ keyword, scope }).toString()}`),
  createOrgMember: (body: any) => http.post<{ ok: boolean; id: number; defaultPassword: string | null }>('/api/vendor/org/members', body),
  updateOrgMember: (uid: number, body: any) => http.patch<{ ok: boolean }>(`/api/vendor/org/members/${uid}`, body),
  deleteOrgMember: (uid: number) => http.del<{ ok: boolean }>(`/api/vendor/org/members/${uid}`),

  invitations: (params: { status?: string; mode?: string } = {}) => {
    const q = new URLSearchParams()
    if (params.status) q.set('status', params.status)
    if (params.mode) q.set('mode', params.mode)
    const s = q.toString()
    return http.get<{ invitations: any[] }>(`/api/vendor/org/invitations${s ? `?${s}` : ''}`)
  },
  createInvitation: (body: any) => http.post<{ ok: boolean; invitation: any }>('/api/vendor/org/invitations', body),
  decideInvitation: (iid: number, result: 'approved' | 'rejected') =>
    http.post<{ ok: boolean; status: string }>(`/api/vendor/invitations/${iid}/decide`, { result }),

  permissions: () => http.get<{ roles: string[]; permissions: any[] }>('/api/vendor/permissions'),
  savePermissions: (updates: { role: string; code: string; allowed: boolean }[]) =>
    http.put<{ ok: boolean }>('/api/vendor/permissions', { updates }),

  stats: (pid: number) => http.get<any>(`/api/vendor/projects/${pid}/stats`),

  // ---- P2：统计 / 错题 / 配置 / 考试 / 台本评审 ----
  myStats: (params: { projectId?: number; role?: string } = {}) => {
    const q = new URLSearchParams()
    if (params.projectId) q.set('project_id', String(params.projectId))
    if (params.role) q.set('role', params.role)
    const s = q.toString()
    return http.get<any>(`/api/vendor/stats/my${s ? `?${s}` : ''}`)
  },
  orgStats: (params: { projectId?: number; role?: string } = {}) => {
    const q = new URLSearchParams()
    if (params.projectId) q.set('project_id', String(params.projectId))
    if (params.role) q.set('role', params.role)
    const s = q.toString()
    return http.get<any>(`/api/vendor/stats/org${s ? `?${s}` : ''}`)
  },
  quality: (pid: number) => http.get<any>(`/api/vendor/projects/${pid}/quality`),
  mistakes: (params: { scope?: string; role?: string; projectId?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.scope) q.set('scope', params.scope)
    if (params.role) q.set('role', params.role)
    if (params.projectId) q.set('project_id', String(params.projectId))
    const s = q.toString()
    return http.get<{ items: any[]; byType: any[]; total: number; learnedCount: number }>(
      `/api/vendor/mistakes${s ? `?${s}` : ''}`
    )
  },
  learnMistake: (qid: number, learned = true) =>
    http.post<{ ok: boolean; id: number; status: string; learned?: boolean }>(`/api/vendor/mistakes/${qid}/learn`, { learned }),

  projectConfig: (pid: number) => http.get<any>(`/api/vendor/projects/${pid}/config`),
  saveProjectConfig: (pid: number, body: { uploaderAsAnnotator: boolean; invalidReasons: string[] }) =>
    http.put<{ ok: boolean }>(`/api/vendor/projects/${pid}/config`, body),

  exam: (pid: number) => http.get<any>(`/api/vendor/projects/${pid}/exam`),
  submitExam: (pid: number, body: { paperId: number; answers: number[] }) =>
    http.post<any>(`/api/vendor/projects/${pid}/exam/submit`, body),

  scriptReviews: (projectId = 0) =>
    http.get<any>(`/api/vendor/script-reviews${projectId ? `?project_id=${projectId}` : ''}`),
  assignScript: (projectId = 0) =>
    http.post<any>(`/api/vendor/script-reviews/assign${projectId ? `?project_id=${projectId}` : ''}`),
  decideScript: (sid: number, result: 'approved' | 'rejected', comment = '') =>
    http.post<{ ok: boolean }>(`/api/vendor/script-reviews/${sid}/decide`, { result, comment }),

  // ---- P4：子组织分配 / 部门 / 快捷工具 / 交付节点验收员 ----
  subOrgCandidates: (keyword = '') =>
    http.get<{ orgs: any[] }>(`/api/vendor/org/sub-orgs${keyword ? `?keyword=${encodeURIComponent(keyword)}` : ''}`),
  projectSubOrgs: (pid: number) => http.get<{ subOrgs: any[] }>(`/api/vendor/projects/${pid}/sub-orgs`),
  createSubOrg: (pid: number, body: { orgId: number; suffix?: string; hours: number }) =>
    http.post<{ ok: boolean; allocatedHours: number; subOrg: any }>(
      `/api/vendor/projects/${pid}/sub-orgs`, body
    ),
  revokeSubOrg: (pid: number, sid: number) =>
    http.del<{ ok: boolean; allocatedHours: number }>(`/api/vendor/projects/${pid}/sub-orgs/${sid}`),

  teams: (keyword = '') =>
    http.get<{ teams: any[] }>(`/api/vendor/org/teams${keyword ? `?keyword=${encodeURIComponent(keyword)}` : ''}`),
  createTeam: (body: { name: string; description?: string; leaderId?: number | null; orgId?: number }) =>
    http.post<{ ok: boolean; team: any }>('/api/vendor/org/teams', body),
  updateTeam: (tid: number, body: { name?: string; description?: string; leaderId?: number | null; status?: string }) =>
    http.patch<{ ok: boolean; team: any }>(`/api/vendor/org/teams/${tid}`, body),
  deleteTeam: (tid: number) => http.del<{ ok: boolean }>(`/api/vendor/org/teams/${tid}`),

  quickTools: () => http.get<{ tools: any[] }>('/api/vendor/quick-tools'),
  createQuickTool: (body: { name: string; action: string; text: string; hotkey: string }) =>
    http.post<{ ok: boolean; tool: any }>('/api/vendor/quick-tools', body),
  updateQuickTool: (tid: number, body: Partial<{ name: string; action: string; text: string; hotkey: string }>) =>
    http.patch<{ ok: boolean; tool: any }>(`/api/vendor/quick-tools/${tid}`, body),
  deleteQuickTool: (tid: number) => http.del<{ ok: boolean }>(`/api/vendor/quick-tools/${tid}`),

  deliveryAcceptors: (pid: number) =>
    http.get<{ acceptors: { id: number; name: string; roleLabel: string }[] }>(
      `/api/vendor/projects/${pid}/delivery-acceptors`
    ),
  updateNode: (pid: number, nid: number, body: { name?: string; tasks?: number; hours?: number; acceptorId?: number | null }) =>
    http.patch<{ ok: boolean; node: any }>(`/api/vendor/projects/${pid}/deliveries/nodes/${nid}`, body),

  // ---- G4：组织设置 / 服务商 / 合作申请 ----
  orgSettings: () => http.get<{ org: any }>('/api/vendor/org/settings'),
  saveOrgSettings: (body: { name?: string; description?: string; industry?: string }) =>
    http.put<{ ok: boolean; org: any }>('/api/vendor/org/settings', body),
  saveThreshold: (threshold: number) =>
    http.put<{ ok: boolean; threshold: number }>('/api/vendor/org/settings/threshold', { threshold }),
  addIp: (body: { ip: string; remark?: string }) =>
    http.post<{ ok: boolean; ip: any }>('/api/vendor/org/ip-whitelist', body),
  deleteIp: (iid: number) => http.del<{ ok: boolean }>(`/api/vendor/org/ip-whitelist/${iid}`),

  partners: () => http.get<{ partners: any[] }>('/api/vendor/partners'),
  endPartner: (id: number) => http.del<{ ok: boolean }>(`/api/vendor/partners/${id}`),
  partnerRequests: (box: 'inbox' | 'mine' = 'inbox') =>
    http.get<{ requests: any[]; mine: boolean }>(`/api/vendor/partner-requests?box=${box}`),
  createPartnerRequest: (body: { orgCode: string; message?: string }) =>
    http.post<{ ok: boolean; id: number; toOrg: string }>('/api/vendor/partner-requests', body),
  decidePartnerRequest: (id: number, result: 'approved' | 'rejected') =>
    http.post<{ ok: boolean; status: string; statusLabel: string }>(
      `/api/vendor/partner-requests/${id}/decide`, { result }
    ),

  // ---- G5：我的标注 / 审核工作台 / AI 质检 ----
  myAnnotations: (params: {
    projectId?: number; status?: string; qcStatus?: string; node?: string
    scope?: string; page?: number; size?: number
  } = {}) => {
    const q = new URLSearchParams()
    if (params.projectId) q.set('project_id', String(params.projectId))
    if (params.status) q.set('status', params.status)
    if (params.qcStatus) q.set('qc_status', params.qcStatus)
    if (params.node) q.set('node', params.node)
    if (params.scope) q.set('scope', params.scope)
    if (params.page) q.set('page', String(params.page))
    if (params.size) q.set('size', String(params.size))
    const s = q.toString()
    return http.get<{ items: any[]; total: number; page: number; size: number }>(
      `/api/vendor/my-annotations${s ? `?${s}` : ''}`
    )
  },
  annotationNodes: () => http.get<{ nodes: string[] }>('/api/vendor/my-annotations/nodes'),
  auditWorkbench: (projectId = 0) =>
    http.get<any>(`/api/vendor/audit/workbench${projectId ? `?project_id=${projectId}` : ''}`),
  auditSubmit: (nodeIds: number[]) =>
    http.post<{ ok: boolean; submitted: number }>('/api/vendor/audit/submit', { nodeIds }),
  deleteNode: (pid: number, nid: number) =>
    http.del<{ ok: boolean }>(`/api/vendor/projects/${pid}/deliveries/nodes/${nid}`),
  aiValidate: (tid: number, useLlm = false) =>
    http.post<{ ok: boolean; validation: any }>(`/api/vendor/tasks/${tid}/ai-validate`, { useLlm }),
  aiValidateBatch: (projectId = 0) =>
    http.post<{ ok: boolean; count: number; passed: number; failed: number }>(
      `/api/vendor/ai-validate/batch${projectId ? `?project_id=${projectId}` : ''}`
    ),
  aiValidations: (params: { status?: string; projectId?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.status) q.set('status', params.status)
    if (params.projectId) q.set('project_id', String(params.projectId))
    const s = q.toString()
    return http.get<{ items: any[] }>(`/api/vendor/ai-validations${s ? `?${s}` : ''}`)
  },
  importRecordings: (pid: number, files: File[], batch = '') => {
    const form = new FormData()
    form.set('project_id', String(pid))
    form.set('target', 'tasks')
    if (batch) form.set('batch', batch)
    files.forEach((f) => form.append('files', f, f.name))
    return http.upload<{ ok: boolean; count: number; tasks: number[] }>('/api/import', form)
  },

  preferences: () => http.get<{ preferences: any }>('/api/preferences'),
  savePreferences: (preferences: any) =>
    http.put<{ ok: boolean; preferences: any }>('/api/preferences', { preferences }),

  // 拾音语音包导入 / 千城交付包
  shiyinImport: (pid: number, form: FormData) =>
    http.upload<ShiyinImportResp>(`/api/vendor/projects/${pid}/shiyin-import`, form),
  qianchengPreview: (pid: number, opts: QianchengOptions) =>
    http.post<QianchengPreview>(`/api/vendor/projects/${pid}/qiancheng/preview`, opts),
  qianchengStart: (pid: number, opts: QianchengOptions) =>
    http.post<{ ok: boolean; exportId: number; jobId: number }>(`/api/vendor/projects/${pid}/qiancheng/exports`, opts),
  qianchengExports: (pid: number) =>
    http.get<{ exports: QianchengExport[]; pending: number; delivered: number; deliveredVoiceSec: number }>(
      `/api/vendor/projects/${pid}/qiancheng/exports`
    ),
  qianchengVoid: (pid: number, eid: number) =>
    http.post<{ ok: boolean; released: number }>(`/api/vendor/projects/${pid}/qiancheng/exports/${eid}/void`),
  qianchengDownloadUrl: (pid: number, eid: number) =>
    `${(import.meta.env.VITE_API_BASE as string) || ''}/api/vendor/projects/${pid}/qiancheng/exports/${eid}/download`,
  job: (jid: number) =>
    http.get<{ id: number; status: string; progress: number; message: string; error: string | null }>(`/api/jobs/${jid}`)
}

/** 拾音导入（千城交付）任务的检查结果，规则与千城导出剔除一致 */
export interface QianchengChecks {
  mode: 'qiancheng'
  errors: string[]
  warnings: string[]
  invalid: (InvalidMark & { by?: string; at?: string }) | null
  fileSec: number
  invalidReasons: string[]
  qcReasons: string[]
}
export interface InvalidMark { reason: string; note?: string }
export interface QcNote { reasons: string[]; comment: string; reviewer: string; at: string }
