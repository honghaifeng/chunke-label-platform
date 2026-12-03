const { request } = require('../../utils/request')
const { duration } = require('../../utils/format')
const { withToken } = require('../../utils/avatar')

const EMPTY_COUNTS = { pending: 0, submitted: 0, rejected: 0, approved: 0 }

Page({
  data: {
    loading: true,
    userName: '发音人',
    userInitial: '语',
    greeting: '你好',
    profile: {},
    stats: { taskCounts: EMPTY_COUNTS, progress: 0 },
    nextTask: null,
    approvedDuration: '0秒',
    targetDuration: '2小时',
    pendingUploads: [],
    showGuide: false,
    guestMode: false
  },

  onShow() {
    if (!wx.getStorageSync('accessToken')) {
      this.setData({ guestMode: true, loading: false, userName: '游客', userInitial: '游', avatarUrl: '' })
      return
    }
    this.setData({ guestMode: false, pendingUploads: wx.getStorageSync('pendingUploads') || [] })
    this.loadOverview()
  },

  onPullDownRefresh() {
    this.loadOverview().finally(() => wx.stopPullDownRefresh())
  },

  async loadOverview() {
    try {
      const result = await request('/api/collection/overview')
      const hour = new Date().getHours()
      const greeting = hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好'
      this.setData({
        loading: false,
        userName: result.user.name,
        userInitial: result.user.name.slice(0, 1),
        avatarUrl: withToken(result.user.avatarUrl),
        greeting,
        profile: result.profile,
        stats: { ...result.stats, taskCounts: { ...EMPTY_COUNTS, ...result.stats.taskCounts } },
        nextTask: result.nextTask,
        approvedDuration: duration(result.stats.approvedSeconds),
        targetDuration: duration(result.stats.targetSeconds)
      })
      getApp().globalData.profile = result.profile
    } catch (error) {
      this.setData({ loading: false })
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  startTask() {
    if (!wx.getStorageSync('accessToken')) {
      this.goLogin()
      return
    }
    if (!this.data.nextTask) return
    const missingIdentity = !this.data.avatarUrl || !this.data.userName || ['发音人', '方言发音人'].includes(this.data.userName)
    if (missingIdentity) {
      wx.showModal({
        title: '请先完善个人信息',
        content: '接单前需要设置本人头像和昵称，并补全其他发音人资料。完善后即可返回继续领取。',
        confirmText: '去设置',
        success: result => { if (result.confirm) wx.switchTab({ url: '/pages/profile/profile' }) }
      })
      return
    }
    const targeted = this.data.nextTask.assignmentMode !== 'public'
    if ((targeted && this.data.profile.qualificationStatus !== 'approved') || !this.data.profile.consentGiven) {
      wx.showModal({
        title: targeted ? '先完成发音人认证' : '先完成采集授权',
        content: targeted ? '请在“我的”页面完善资料并确认采集授权，审核通过后即可上传录音。' : '请在“我的”页面确认采集授权后即可参加公开采集。',
        confirmText: '去完善',
        success: (result) => { if (result.confirm) wx.switchTab({ url: '/pages/profile/profile' }) }
      })
      return
    }
    wx.navigateTo({ url: `/pages/record/record?id=${this.data.nextTask.id}` })
  },

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  goTasks() {
    wx.switchTab({ url: '/pages/tasks/tasks' })
  },

  goUploads() {
    wx.navigateTo({ url: '/pages/uploads/uploads' })
  },

  toggleGuide() {
    this.setData({ showGuide: !this.data.showGuide })
  },

  goRework() {
    getApp().globalData.taskFilter = 'rejected'
    wx.switchTab({ url: '/pages/tasks/tasks' })
  }
})
