const { request } = require('../../utils/request')

function token(value) {
  return String(Math.round(Number(value) || 0))
}

Page({
  data: {
    balanceText: '0', availableText: '0', frozenText: '0', settledText: '0',
    presets: [
      { value: 1000, label: '10元 / 1000币' }, { value: 5000, label: '50元 / 5000币' },
      { value: 10000, label: '100元 / 10000币' }, { value: 50000, label: '500元 / 50000币' }
    ],
    selectedAmount: 1000,
    customAmount: '',
    ledger: [],
    paying: false,
    withdrawals: [],
    ledgerTab: 'recharge',
    availableYuan: '0.00',
    statusLabels: {
      pending_review: '待审核', approved: '待付款', transferring: '待收款',
      paid: '已到账', failed: '付款失败', rejected: '已拒绝', cancelled: '已取消'
    }
  },

  onShow() {
    const walletTab = getApp().globalData.walletTab
    if (walletTab) {
      this.setData({ ledgerTab: walletTab })
      getApp().globalData.walletTab = null
    }
    this.loadWallet()
  },
  onPullDownRefresh() { this.loadWallet().finally(() => wx.stopPullDownRefresh()) },

  async loadWallet() {
    try {
      const [result, withdrawalResult] = await Promise.all([
        request('/api/collection/payments/wallet'),
        request('/api/collection/payments/withdrawals')
      ])
      this.setData({
        balanceText: token(result.tokenBalance),
        availableText: token(result.tokenAvailable),
        availableYuan: (Number(result.tokenAvailable || 0) / 100).toFixed(2),
        frozenText: token(result.tokenFrozen),
        settledText: token(result.tokenSettled),
        withdrawals: withdrawalResult.items || [],
        ledger: (result.ledger || []).map(item => ({ ...item, amountText: token(Math.abs(item.tokenAmount)) }))
      })
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  selectAmount(event) {
    this.setData({ selectedAmount: Number(event.currentTarget.dataset.value), customAmount: '' })
  },

  onAmountInput(event) {
    this.setData({ customAmount: event.detail.value, selectedAmount: 0 })
  },

  async recharge() {
    const amount = this.data.customAmount ? Math.round(Number(this.data.customAmount) * 100) : this.data.selectedAmount
    if (!amount || amount < 100 || amount > 1000000) {
      wx.showToast({ title: '购买金额应为 1～10000 元', icon: 'none' })
      return
    }
    this.setData({ paying: true })
    try {
      const account = wx.getAccountInfoSync().miniProgram
      const system = wx.getSystemInfoSync()
      const login = await new Promise((resolve, reject) => {
        wx.login({ success: resolve, fail: () => reject(new Error('无法获取微信登录态')) })
      })
      const order = await request('/api/collection/payments/virtual/recharge', {
        method: 'POST',
        data: {
          amountFen: amount,
          code: login.code,
          envVersion: account.envVersion,
          platform: system.platform
        }
      })
      const params = order.virtualParams
      await new Promise((resolve, reject) => {
        wx.requestVirtualPayment({
          signData: params.signData,
          paySig: params.paySig,
          signature: params.signature,
          mode: params.mode,
          success: resolve,
          fail: error => reject(new Error(error.errCode === -2 ? '已取消支付，订单未扣款' : error.errMsg || '虚拟支付未完成'))
        })
      })
      await this.waitForPayment(order.orderId, 0)
    } catch (error) {
      wx.showModal({ title: '购买提示', content: error.message, showCancel: false })
    } finally {
      this.setData({ paying: false })
      this.loadWallet()
    }
  },

  openWithdraw() {
    wx.navigateTo({ url: '/pages/withdraw/withdraw' })
  },

  switchLedgerTab(event) {
    this.setData({ ledgerTab: event.currentTarget.dataset.tab })
  },

  async confirmReceive(event) {
    const item = event.currentTarget.dataset.item
    if (!item) return
    try {
      if (!item.packageInfo) {
        await request(`/api/collection/payments/withdrawals/${item.id}`)
        wx.showToast({ title: '收款状态已更新', icon: 'success' })
        await this.loadWallet()
        return
      }
      await new Promise((resolve, reject) => {
        wx.requestMerchantTransfer({
          mchId: '1401720202',
          appId: 'wxd4086674e6caa037',
          package: item.packageInfo,
          openId: item.openId,
          success: resolve,
          fail: error => reject(new Error(error.errMsg || '收款确认未完成'))
        })
      })
      const result = await request(`/api/collection/payments/withdrawals/${item.id}`)
      const paid = result.withdrawal && result.withdrawal.status === 'paid'
      wx.showToast({ title: paid ? '微信零钱已到账' : '已确认，等待微信处理', icon: 'success' })
      await this.loadWallet()
    } catch (error) {
      wx.showModal({ title: '收款提示', content: error.message, showCancel: false })
    }
  },

  async cancelWithdrawal(event) {
    const id = event.currentTarget.dataset.id
    try {
      await request(`/api/collection/payments/withdrawals/${id}/cancel`, { method: 'POST' })
      wx.showToast({ title: '提现已取消', icon: 'success' })
      this.loadWallet()
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  async waitForPayment(orderId, attempt) {
    if (attempt >= 4) {
      wx.showModal({ title: '支付确认中', content: '微信已受理支付，方言币入账可能稍有延迟，请稍后下拉刷新。', showCancel: false })
      return
    }
    await new Promise(resolve => setTimeout(resolve, 1200))
    const result = await request(`/api/collection/payments/orders/${orderId}`)
    if (result.order.status === 'paid') {
      wx.showToast({ title: '方言币已到账', icon: 'success' })
      return
    }
    return this.waitForPayment(orderId, attempt + 1)
  }
})
