const { request } = require('../../utils/request')

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'todo', label: '待录制' },
  { key: 'submitted', label: '质检中' },
  { key: 'rejected', label: '返修' },
  { key: 'approved', label: '已通过' }
]

Page({
  data: {
    loading: true,
    scope: 'mine',
    allTasks: [],
    visibleTasks: [],
    activeFilter: 'all',
    filters: FILTERS.map(item => ({ ...item, count: null })),
    guestMode: false
  },

  onShow() {
    if (!wx.getStorageSync('accessToken')) {
      this.setData({ guestMode: true, loading: true, allTasks: [], visibleTasks: [] })
      this.loadGuestTasks()
      return
    }
    const requested = getApp().globalData.taskFilter
    if (requested) {
      this.setData({ activeFilter: requested, scope: 'mine' })
      getApp().globalData.taskFilter = null
    }
    this.setData({ guestMode: false })
    this.loadTasks()
  },

  onPullDownRefresh() {
    this.loadTasks().finally(() => wx.stopPullDownRefresh())
  },

  switchScope(event) {
    const scope = event.currentTarget.dataset.scope
    if (scope === this.data.scope) return
    this.setData({ scope, loading: true })
    this.loadTasks()
  },

  async loadGuestTasks() {
    try {
      const [taskResult, batchResult] = await Promise.all([
        request('/api/collection/public/tasks'),
        request('/api/collection/public/batches')
      ])
      const tasks = taskResult.items.map(task => ({
        ...task,
        kind: 'task',
        uid: `task-${task.id}`,
        claimable: true,
        actionText: '登录领取',
        metaText: `${task.district || task.region} · 建议 ${task.recommendedSeconds} 秒`
      }))
      const batches = batchResult.items.map(batch => ({
        ...batch,
        kind: 'batch',
        uid: `batch-${batch.id}`,
        status: 'pending',
        statusLabel: '公开可领取',
        claimable: false,
        actionText: `登录领取 ${batch.textCount} 条`,
        progress: { approved: batch.approvedRecordings, total: batch.targetRecordings },
        metaText: `每包 ${batch.textCount} 条 · 每条 ${batch.copiesRequired} 份 · 剩余 ${batch.remainingSeats} 个名额`
      }))
      const allTasks = [...batches, ...tasks]
      this.setData({ allTasks, visibleTasks: allTasks, loading: false })
    } catch (error) {
      this.setData({ loading: false })
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  async loadTasks() {
    try {
      const scope = this.data.scope
      const [taskResult, batchResult] = await Promise.all([
        request(`/api/collection/tasks?status=all&scope=${scope}`),
        request(scope === 'hall' ? '/api/collection/batches' : '/api/collection/assignments')
      ])
      const tasks = taskResult.items
        .filter(task => !task.assignmentId)
        .map(task => ({
          ...task,
          kind: 'task',
          uid: `task-${task.id}`,
          metaText: `${task.district || task.region} · 建议 ${task.recommendedSeconds} 秒`
        }))
      const batches = batchResult.items.map(batch => {
        const mine = scope === 'mine'
        const progress = mine ? batch.progress : { approved: batch.approvedRecordings, total: batch.targetRecordings }
        const status = mine ? batch.status : 'pending'
        const statusLabel = mine ? batch.statusLabel : batch.assignmentId ? '已领取' : batch.claimable ? '可领取' : '名额已满'
        const actionText = mine
          ? batch.nextTaskId ? '继续采集' : '查看进度'
          : batch.assignmentId ? '继续采集' : batch.claimable ? `领取并录制 ${batch.textCount} 条` : '名额已满'
        return {
          ...batch,
          kind: 'batch',
          uid: `batch-${mine ? batch.assignmentId : batch.id}`,
          status,
          statusLabel,
          actionText,
          progress,
          metaText: mine
            ? `${batch.textCount} 条文本 · 已通过 ${progress.approved}/${progress.total}`
            : `每包 ${batch.textCount} 条 · 每条 ${batch.copiesRequired} 份 · 剩余 ${batch.remainingSeats} 个名额`
        }
      })
      this.setData({ allTasks: [...batches, ...tasks], loading: false })
      this.applyFilter(scope === 'hall' ? 'all' : this.data.activeFilter)
    } catch (error) {
      this.setData({ loading: false })
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  changeFilter(event) {
    this.applyFilter(event.currentTarget.dataset.key)
  },

  applyFilter(filter) {
    const allTasks = this.data.allTasks
    const count = status => allTasks.filter(task => task.status === status).length
    const filters = FILTERS.map(item => ({
      ...item,
      count: item.key === 'all' ? null : item.key === 'todo' ? count('pending') + count('rejected') : count(item.key)
    }))
    const selected = filter === 'all' ? allTasks : filter === 'todo'
      ? allTasks.filter(task => ['pending', 'rejected'].includes(task.status))
      : allTasks.filter(task => task.status === filter)
    const visibleTasks = selected.map(task => ({
      ...task,
      issueText: task.kind === 'task' ? this.issueText(task) : '',
      actionText: task.kind === 'batch' ? task.actionText : task.claimable ? '领取采集' : task.status === 'pending' ? '去录制' : task.status === 'rejected' ? '去返修' : '查看详情'
    }))
    this.setData({ activeFilter: filter, filters, visibleTasks })
  },

  issueText(task) {
    if (!task.recording) return '请重新录制'
    if (task.recording.reviewComment) return task.recording.reviewComment
    const issues = task.recording.issues || []
    return issues.length ? issues.map(issue => issue.message).join('；') : '请按质检要求重新录制'
  },

  async ensureConsent() {
    if (!wx.getStorageSync('accessToken')) {
      wx.showModal({
        title: '登录后领取任务',
        content: '你可以先浏览任务说明；准备领取时再登录，登录后如资料不完整会引导到个人资料页补齐。',
        confirmText: '去登录',
        success: result => { if (result.confirm) wx.navigateTo({ url: '/pages/login/login' }) }
      })
      return false
    }
    const overview = await request('/api/collection/overview')
    const identityMissing = [
      ...(overview.user.avatarUrl ? [] : ['头像']),
      ...(!overview.user.name || overview.user.name === '方言发音人' ? ['昵称'] : [])
    ]
    if (identityMissing.length) {
      wx.showModal({
        title: '请先完善个人信息',
        content: `接单前需要在个人资料页设置：${identityMissing.join('、')}。补齐后再返回领取任务。`,
        confirmText: '去设置',
        success: result => { if (result.confirm) wx.switchTab({ url: '/pages/profile/profile' }) }
      })
      return false
    }
    if (!overview.profile.consentGiven) {
      wx.showModal({
        title: '先完成采集授权',
        content: '公开任务面向微信用户开放，领取前请在“我的”页面确认采集授权。',
        confirmText: '去授权',
        success: result => { if (result.confirm) wx.switchTab({ url: '/pages/profile/profile' }) }
      })
      return false
    }
    const required = [
      ['gender', '性别'], ['ageGroup', '年龄段'], ['province', '省份'],
      ['city', '城市'], ['district', '区县'], ['dialect', '主要方言']
    ]
    const missing = required.filter(([field]) => !String(overview.profile[field] || '').trim()).map(([, label]) => label)
    if (missing.length) {
      wx.showModal({
        title: '请先补全发音人资料',
        content: `领取公开任务前必须填写：${missing.join('、')}。录音设备信息会在录制时自动采集，无需手填。`,
        confirmText: '去补全',
        success: result => { if (result.confirm) wx.switchTab({ url: '/pages/profile/profile' }) }
      })
      return false
    }
    return true
  },

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  async openTask(event) {
    const uid = event.currentTarget.dataset.id
    const task = this.data.visibleTasks.find(item => item.uid === uid)
    if (!task) return
    const claiming = Boolean(task.claimable || this.data.guestMode)
    try {
      if (task.kind === 'batch') {
        if ((task.claimable || this.data.guestMode) && !(await this.ensureConsent())) return
        let assignmentId = task.assignmentId
        if (!assignmentId && task.claimable) {
          const result = await request(`/api/collection/batches/${task.batchId}/claim`, { method: 'POST' })
          assignmentId = result.assignment.assignmentId
          wx.showToast({ title: '领取成功', icon: 'success' })
        }
        if (!assignmentId) return
        wx.navigateTo({ url: `/pages/batch/batch?id=${assignmentId}` })
        return
      }
      if (task.claimable) {
        if (!(await this.ensureConsent())) return
        await request(`/api/collection/tasks/${task.id}/claim`, { method: 'POST' })
        wx.showToast({ title: '领取成功', icon: 'success' })
      }
      wx.navigateTo({ url: `/pages/record/record?id=${task.id}` })
    } catch (error) {
      wx.showModal({ title: claiming ? '暂时不能领取' : '暂时不能打开', content: error.message, showCancel: false })
      this.loadTasks()
    }
  }
})
