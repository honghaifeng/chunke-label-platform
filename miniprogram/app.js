App({
  globalData: {
    brand: 'XR方言留声机',
    user: null,
    profile: null
  },

  onLaunch() {
    if (!wx.getStorageSync('pendingUploads')) {
      wx.setStorageSync('pendingUploads', [])
    }
    this.checkForUpdates()
  },

  checkForUpdates() {
    if (!wx.getUpdateManager) return
    const manager = wx.getUpdateManager()
    manager.onUpdateReady(() => {
      wx.showModal({
        title: '新版本已准备好',
        content: '已优化录音、任务和上传体验，重启后即可使用。',
        confirmText: '立即更新',
        success: result => { if (result.confirm) manager.applyUpdate() }
      })
    })
    manager.onUpdateFailed(() => {
      wx.showToast({ title: '版本更新失败，请稍后重试', icon: 'none' })
    })
  }
})
