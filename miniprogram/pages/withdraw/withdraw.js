const { request } = require('../../utils/request')

Page({
  data: {
    loading: true,
    availableText: '0',
    availableYuan: '0.00',
    withdrawAmount: '',
    withdrawYuan: '0.00',
    amountHint: '',
    canSubmit: false,
    withdrawing: false,
    submitted: false,
    submittedYuan: '0.00',
    withdrawalId: ''
  },

  onLoad() {
    this.loadWallet()
  },

  onPullDownRefresh() {
    this.loadWallet().finally(() => wx.stopPullDownRefresh())
  },

  async loadWallet() {
    try {
      const result = await request('/api/collection/payments/wallet')
      const available = Math.round(Number(result.tokenAvailable) || 0)
      const availableText = String(available)
      this.setData({
        loading: false,
        availableText,
        availableYuan: (available / 100).toFixed(2)
      })
      this.syncAmount(available >= 10 ? availableText : '')
    } catch (error) {
      this.setData({ loading: false, amountHint: error.message })
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  syncAmount(value) {
    const withdrawAmount = String(value || '')
    const amount = Number(withdrawAmount)
    const available = Number(this.data.availableText)
    let amountHint = ''
    if (available < 10) amountHint = '当前可提现余额不足 10 方言币，暂不能提交'
    else if (withdrawAmount && (!Number.isInteger(amount) || amount < 10)) amountHint = '微信支付单笔最低 10 方言币（¥0.10）'
    else if (amount > available) amountHint = '输入数量超过当前可提现余额'
    const canSubmit = Boolean(withdrawAmount && Number.isInteger(amount) && amount >= 10 && amount <= available)
    this.setData({
      withdrawAmount,
      withdrawYuan: (Number(withdrawAmount || 0) / 100).toFixed(2),
      amountHint,
      canSubmit
    })
  },

  onWithdrawInput(event) {
    this.syncAmount(event.detail.value)
  },

  withdrawAll() {
    this.syncAmount(this.data.availableText)
  },

  async requestWithdrawal() {
    if (!this.data.canSubmit || this.data.withdrawing) return
    const amount = Number(this.data.withdrawAmount)
    this.setData({ withdrawing: true })
    try {
      const result = await request('/api/collection/payments/withdraw', {
        method: 'POST',
        data: { tokenAmount: amount }
      })
      getApp().globalData.walletTab = 'withdrawals'
      this.setData({
        submitted: true,
        submittedYuan: this.data.withdrawYuan,
        withdrawalId: result.withdrawal ? result.withdrawal.id : ''
      })
    } catch (error) {
      wx.showModal({ title: '提现申请未完成', content: error.message, showCancel: false })
    } finally {
      this.setData({ withdrawing: false })
    }
  },

  goRecords() {
    getApp().globalData.walletTab = 'withdrawals'
    wx.navigateBack()
  }
})
