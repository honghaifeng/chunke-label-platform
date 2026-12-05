const { upload } = require('../../utils/request')

Page({
  data: { items: [], uploading: false },

  onShow() { this.refresh() },

  onPullDownRefresh() {
    this.refresh()
    wx.stopPullDownRefresh()
  },

  refresh() {
    this.setData({ items: wx.getStorageSync('pendingUploads') || [] })
  },

  saveItems(items) {
    wx.setStorageSync('pendingUploads', items)
    this.setData({ items })
  },

  continueUpload(event) {
    wx.navigateTo({ url: `/pages/record/record?id=${event.currentTarget.dataset.id}` })
  },

  removeRecording(event) {
    const localId = event.currentTarget.dataset.id
    const item = this.data.items.find(recording => recording.localId === localId)
    if (!item) return
    wx.showModal({
      title: '删除本机录音？',
      content: '删除后无法恢复，请确认这条录音不再需要上传。',
      confirmText: '删除',
      confirmColor: '#a65340',
      success: result => {
        if (!result.confirm) return
        const fileSystem = wx.getFileSystemManager()
        fileSystem.unlink({ filePath: item.filePath, fail: () => {} })
        this.saveItems(this.data.items.filter(recording => recording.localId !== localId))
      }
    })
  },

  async retryAll() {
    if (this.data.uploading) return
    this.setData({ uploading: true })
    const system = wx.getSystemInfoSync()
    let succeeded = 0
    let failed = 0
    for (const item of this.data.items) {
      try {
        await upload('/api/collection/recordings', {
          filePath: item.filePath,
          formData: {
            task_id: String(item.taskId),
            local_id: item.localId,
            device_info: JSON.stringify({ app: 'XR方言留声机', model: system.model, system: system.system, retry: true, collectionCheckIn: item.checkIn || null })
          }
        })
        const next = (wx.getStorageSync('pendingUploads') || []).filter(recording => recording.localId !== item.localId)
        this.saveItems(next)
        succeeded += 1
      } catch (error) {
        failed += 1
        const next = (wx.getStorageSync('pendingUploads') || []).map(recording =>
          recording.localId === item.localId ? { ...recording, uploadFailed: true } : recording)
        this.saveItems(next)
      }
    }
    this.setData({ uploading: false })
    wx.showModal({
      title: succeeded ? '上传完成' : '暂未上传',
      content: `成功 ${succeeded} 条，待重试 ${failed} 条。${failed ? '失败录音仍保留在本机。' : ''}`,
      showCancel: false
    })
  },

  goTasks() { wx.switchTab({ url: '/pages/tasks/tasks' }) }
})
