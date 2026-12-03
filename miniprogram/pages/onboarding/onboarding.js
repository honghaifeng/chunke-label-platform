const { request, upload } = require('../../utils/request')

Page({
  data: {
    avatarUrl: '',
    nickname: '',
    consentGiven: false,
    saving: false
  },

  onLoad() {
    const user = wx.getStorageSync('currentUser') || {}
    const nickname = user.name && user.name !== '方言发音人' ? user.name : ''
    this.setData({ nickname })
  },

  onChooseAvatar(event) {
    this.setData({ avatarUrl: event.detail.avatarUrl })
  },

  onNicknameInput(event) {
    this.setData({ nickname: event.detail.value })
  },

  onConsent(event) {
    this.setData({ consentGiven: event.detail.value.includes('agree') })
  },

  async completeSetup() {
    const avatarUrl = this.data.avatarUrl
    const nickname = this.data.nickname.trim()
    if (!avatarUrl) {
      wx.showToast({ title: '请先选好头像', icon: 'none' })
      return
    }
    if (!nickname) {
      wx.showToast({ title: '请填写你的昵称', icon: 'none' })
      return
    }
    if (!this.data.consentGiven) {
      wx.showToast({ title: '请阅读并同意采集授权', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      await upload('/api/collection/profile/avatar', { filePath: avatarUrl, formData: {} })
      const result = await request('/api/collection/profile', {
        method: 'PUT',
        data: { nickname, consentGiven: true }
      })
      const user = { ...(wx.getStorageSync('currentUser') || {}), name: nickname }
      wx.setStorageSync('currentUser', user)
      getApp().globalData.user = user
      getApp().globalData.profile = result.profile
      wx.reLaunch({ url: '/pages/home/home' })
    } catch (error) {
      wx.showModal({ title: '资料暂未保存', content: error.message, showCancel: false })
    } finally {
      this.setData({ saving: false })
    }
  }
})
