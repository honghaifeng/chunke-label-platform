const { request } = require('../../utils/request')
const config = require('../../config')

Page({
  data: {
    username: '',
    password: '',
    loading: false,
    showDemoAccount: config.showDemoAccount,
    showAccountLogin: false,
    waveBars: [12, 28, 48, 70, 42, 82, 54, 32, 62, 38, 20]
  },

  async onLoad() {
    if (!wx.getStorageSync('accessToken')) return
    try {
      const result = await request('/api/collection/overview')
      this.routeAfterLogin(result.user, result.profile)
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  onInput(event) {
    this.setData({ [event.currentTarget.dataset.field]: event.detail.value })
  },

  toggleAccountLogin() {
    this.setData({ showAccountLogin: !this.data.showAccountLogin })
  },

  fillDemo() {
    this.setData({ username: 'wangmin', password: 'chunke123' })
  },

  finishLogin(result) {
    wx.setStorageSync('accessToken', result.accessToken)
    wx.setStorageSync('currentUser', result.user)
    getApp().globalData.user = result.user
    getApp().globalData.profile = result.profile
    this.routeAfterLogin(result.user, result.profile)
  },

  routeAfterLogin(user, profile) {
    const needsSetup = !profile.avatarUrl || !user.name || user.name === '方言发音人'
    wx.reLaunch({ url: needsSetup ? '/pages/onboarding/onboarding' : '/pages/home/home' })
  },

  async wechatLogin() {
    this.setData({ loading: true })
    try {
      const loginResult = await new Promise((resolve, reject) => {
        wx.login({
          success: resolve,
          fail: () => reject(new Error('无法获取微信登录凭证'))
        })
      })
      if (!loginResult.code) throw new Error('微信登录凭证为空')
      const result = await request('/api/collection/auth/wechat', {
        method: 'POST',
        data: { code: loginResult.code },
        skipAuthRedirect: true
      })
      this.finishLogin(result)
    } catch (error) {
      wx.showModal({ title: '微信登录未完成', content: error.message, showCancel: false })
    } finally {
      this.setData({ loading: false })
    }
  },

  async login() {
    const username = this.data.username.trim()
    const password = this.data.password
    if (!username || !password) {
      wx.showToast({ title: '请输入账号和密码', icon: 'none' })
      return
    }
    this.setData({ loading: true })
    try {
      const result = await request('/api/collection/auth/login', {
        method: 'POST',
        data: { username, password },
        skipAuthRedirect: true
      })
      this.finishLogin(result)
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none', duration: 2500 })
    } finally {
      this.setData({ loading: false })
    }
  }
})
