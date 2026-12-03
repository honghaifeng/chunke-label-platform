const { request, upload } = require('../../utils/request')
const { duration } = require('../../utils/format')
const { withToken } = require('../../utils/avatar')
const { MAJOR_DIALECTS, optionsForRegion } = require('../../utils/dialects')
const config = require('../../config')

const GENDERS = [{ value: '', label: '请选择' }, { value: 'female', label: '女' }, { value: 'male', label: '男' }]
const AGES = [
  { value: '', label: '请选择' },
  { value: 'young', label: '青年 · 20～40岁' },
  { value: 'middle', label: '中年 · 40～60岁' },
  { value: 'senior', label: '老年 · 60岁以上' }
]
const REQUIRED_FIELDS = [
  ['gender', '性别'], ['ageGroup', '年龄段'], ['province', '省份'],
  ['city', '城市'], ['district', '区县'], ['dialect', '主要方言']
]

function missingFields(profile) {
  return REQUIRED_FIELDS.filter(([field]) => !String(profile[field] || '').trim()).map(([, label]) => label)
}

Page({
  data: {
    enablePaymentFeatures: config.enablePaymentFeatures === true,
    guestMode: false,
    userName: '发音人',
    userInitial: '语',
    profile: { consentGiven: false },
    approvedDuration: '0秒',
    reviewingDuration: '0秒',
    completedCount: 0,
    genderLabels: GENDERS.map(item => item.label),
    ageLabels: AGES.map(item => item.label),
    genderText: '请选择',
    ageText: '请选择',
    genderIndex: 0,
    ageIndex: 0,
    saving: false,
    missingRequired: [],
    missingText: '',
    regionValues: ['', '', ''],
    regionText: '请选择省 / 市 / 区县',
    dialectOptions: MAJOR_DIALECTS,
    dialectLabels: MAJOR_DIALECTS.map(item => item.label),
    dialectIndex: 0,
    dialectText: '请先选择省市区'
  },

  onShow() {
    if (!wx.getStorageSync('accessToken')) {
      this.setData({ guestMode: true })
      return
    }
    this.setData({ guestMode: false })
    this.loadProfile()
  },

  onPullDownRefresh() {
    this.loadProfile().finally(() => wx.stopPullDownRefresh())
  },

  async loadProfile() {
    try {
      const result = await request('/api/collection/overview')
      this.setProfile(result.profile)
      this.setData({
        userName: result.user.name,
        userInitial: result.user.name.slice(0, 1),
        avatarUrl: withToken(result.user.avatarUrl),
        avatarLocal: '',
        approvedDuration: duration(result.stats.approvedSeconds),
        reviewingDuration: duration(result.stats.reviewingSeconds),
        completedCount: result.stats.taskCounts.approved || 0
      })
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  setProfile(profile) {
    const genderIndex = Math.max(0, GENDERS.findIndex(item => item.value === profile.gender))
    const ageIndex = Math.max(0, AGES.findIndex(item => item.value === profile.ageGroup))
    const location = profile.location
    let missingRequired = missingFields(profile)
    const hasRegion = Boolean(profile.province && profile.city)
    const dialectOptions = hasRegion ? optionsForRegion(profile.province, profile.city) : MAJOR_DIALECTS
    const dialectIndex = Math.max(0, dialectOptions.findIndex(item => item.value === profile.dialect))
    if (hasRegion && !profile.dialect) {
      profile.dialect = dialectOptions[0].value
      missingRequired = missingFields(profile)
    }
    this.setData({
      profile,
      missingRequired,
      missingText: missingRequired.join('、'),
      dialectOptions,
      dialectLabels: dialectOptions.map(item => item.label),
      dialectIndex,
      dialectText: profile.dialect ? dialectOptions[dialectIndex].label : hasRegion ? dialectOptions[0].label : '请先选择省市区',
      genderIndex,
      ageIndex,
      genderText: GENDERS[genderIndex].label,
      ageText: AGES[ageIndex].label,
      regionValues: [profile.province || '', profile.city || '', profile.district || ''],
      regionText: profile.province ? [profile.province, profile.city, profile.district].filter(Boolean).join(' / ') : '请选择省 / 市 / 区县',
      locationText: location ? `${Number(location.latitude).toFixed(6)}, ${Number(location.longitude).toFixed(6)}` : '',
      locationUpdatedAt: location ? `更新于 ${location.updatedAt} · 精度约 ${Math.round(location.accuracy || 0)} 米` : ''
    })
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field
    if (field === 'nickname') {
      this.setData({ userName: event.detail.value, userInitial: event.detail.value.slice(0, 1) || '语' })
      return
    }
    this.setData({ [`profile.${field}`]: event.detail.value })
  },

  onChooseAvatar(event) {
    const avatarUrl = event.detail.avatarUrl
    this.setData({ avatarUrl, avatarLocal: avatarUrl })
  },

  onPicker(event) {
    const field = event.currentTarget.dataset.field
    const index = Number(event.detail.value)
    const options = field === 'gender' ? GENDERS : AGES
    const profile = { ...this.data.profile, [field]: options[index].value }
    const missingRequired = missingFields(profile)
    this.setData({
      profile,
      missingRequired,
      missingText: missingRequired.join('、'),
      [field === 'gender' ? 'genderIndex' : 'ageIndex']: index,
      [field === 'gender' ? 'genderText' : 'ageText']: options[index].label
    })
  },

  onRegionChange(event) {
    const values = event.detail.value.map(value => String(value || ''))
    const [province = '', city = '', district = ''] = values
    const dialectOptions = optionsForRegion(province, city)
    const selected = dialectOptions[0]
    const profile = { ...this.data.profile, province, city, district, dialect: selected.value }
    const missingRequired = missingFields(profile)
    this.setData({
      profile,
      missingRequired,
      missingText: missingRequired.join('、'),
      regionValues: values,
      regionText: values.filter(Boolean).join(' / '),
      dialectOptions,
      dialectLabels: dialectOptions.map(item => item.label),
      dialectIndex: 0,
      dialectText: selected.label
    })
  },

  onDialectChange(event) {
    const index = Number(event.detail.value)
    const selected = this.data.dialectOptions[index]
    const profile = { ...this.data.profile, dialect: selected.value }
    const missingRequired = missingFields(profile)
    this.setData({ profile, missingRequired, missingText: missingRequired.join('、'), dialectIndex: index, dialectText: selected.label })
  },

  onConsent(event) {
    this.setData({ 'profile.consentGiven': event.detail.value.includes('agree') })
  },

  async saveProfile() {
    const profile = this.data.profile
    this.setData({ saving: true })
    try {
      let avatarUrl = this.data.avatarUrl
      if (this.data.avatarLocal) {
        const avatarResult = await upload('/api/collection/profile/avatar', {
          filePath: this.data.avatarLocal,
          formData: {}
        })
        avatarUrl = withToken(avatarResult.avatarUrl)
      }
      const result = await request('/api/collection/profile', {
        method: 'PUT',
        data: {
          nickname: this.data.userName.trim(),
          gender: profile.gender,
          ageGroup: profile.ageGroup,
          occupation: profile.occupation,
          province: profile.province,
          city: profile.city,
          district: profile.district,
          dialect: profile.dialect,
          consentGiven: profile.consentGiven
        }
      })
      this.setProfile(result.profile)
      this.setData({ avatarUrl, avatarLocal: '' })
      wx.showToast({ title: '资料已保存', icon: 'success' })
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },

  async getLocation() {
    if (this.data.locationLoading) return
    this.setData({ locationLoading: true })
    try {
      const location = await new Promise((resolve, reject) => {
        wx.getLocation({ type: 'wgs84', success: resolve, fail: reject })
      })
      const result = await request('/api/collection/profile/location', {
        method: 'POST',
        data: {
          latitude: location.latitude,
          longitude: location.longitude,
          accuracy: location.accuracy || 0
        }
      })
      this.setProfile(result.profile)
      wx.showToast({ title: '定位已保存', icon: 'success' })
    } catch (error) {
      const message = error.errMsg || error.message || '定位失败'
      const denied = /auth|permission|deny/i.test(message)
      wx.showModal({
        title: denied ? '需要位置权限' : '定位未完成',
        content: denied ? '请在设置中允许微信获取你的位置，然后返回重试。' : message,
        confirmText: denied ? '去设置' : '知道了',
        showCancel: denied,
        success: result => { if (denied && result.confirm) wx.openSetting() }
      })
    } finally {
      this.setData({ locationLoading: false })
    }
  },

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  goUploads() {
    wx.navigateTo({ url: '/pages/uploads/uploads' })
  },

  goWallet() {
    wx.navigateTo({ url: '/pages/wallet/wallet' })
  },

  showConsent() {
    wx.showModal({
      title: '采集授权与隐私说明',
      content: '录音、方言和地区资料仅用于本项目的数据生产、质量验收与交付。平台按账号和任务隔离数据，并保留质检与操作记录。请勿在录音中录入身份证号、银行卡号、详细住址等无关敏感信息。',
      confirmText: '我知道了',
      showCancel: false
    })
  },

  logout() {
    wx.showModal({
      title: '退出当前账号？',
      content: '本机尚未上传的录音会继续保留。',
      confirmText: '退出',
      success: async result => {
        if (!result.confirm) return
        try {
          await request('/api/collection/auth/logout', { method: 'POST' })
        } catch (error) {
          // 本地退出不依赖网络，服务端会话将在有效期后自动失效。
        }
        wx.removeStorageSync('accessToken')
        wx.removeStorageSync('currentUser')
        wx.reLaunch({ url: '/pages/login/login' })
      }
    })
  }
})
