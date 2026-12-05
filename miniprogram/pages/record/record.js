const { request, upload } = require('../../utils/request')
const { saveAsWav } = require('../../utils/wav')
const { clock, fileSize } = require('../../utils/format')
const config = require('../../config')

Page({
  data: {
    task: null,
    phase: 'idle',
    timeText: '00:00',
    seconds: 0,
    bars: [18, 34, 24, 48, 32, 62, 42, 78, 52, 36, 68, 90, 58, 38, 72, 50, 82, 44, 64, 30, 54, 36, 24, 42, 18],
    localRecording: null,
    uploadResult: null,
    playing: false,
    showStandard: true,
    hasUploadedBefore: false,
    assignment: null,
    nextTaskId: null,
    checkIn: null,
    checkInLoading: false,
    checkInCached: false
  },

  onLoad(options) {
    this.taskId = Number(options.id)
    this.recorder = wx.getRecorderManager()
    this.player = wx.createInnerAudioContext()
    this.bindRecorder()
    this.bindPlayer()
    this.loadTask()
  },

  onUnload() {
    this.clearTimer()
    if (this.data.phase === 'recording') this.recorder.stop()
    this.player.destroy()
  },

  bindRecorder() {
    this.recorder.onStart(() => {
      this.setData({ phase: 'recording', seconds: 0, timeText: '00:00', uploadResult: null })
      if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
      this.timer = setInterval(() => {
        const seconds = this.data.seconds + 1
        this.setData({ seconds, timeText: clock(seconds) })
        if (seconds >= config.maxDurationSeconds) this.recorder.stop()
      }, 1000)
    })

    if (this.recorder.onFrameRecorded) {
      this.recorder.onFrameRecorded(result => {
        if (this.data.phase === 'recording' && result.frameBuffer) this.updateLevels(result.frameBuffer)
      })
    }

    this.recorder.onStop(async (result) => {
      this.clearTimer()
      if (wx.vibrateShort) wx.vibrateShort({ type: 'light' })
      this.setData({ phase: 'processing' })
      try {
        const localId = this.localId
        const saved = await saveAsWav(result.tempFilePath, localId, config.sampleRate)
        const seconds = Math.round(((saved.fileSize - 44) / (config.sampleRate * 2)) * 10) / 10
        const localRecording = {
          taskId: this.taskId,
          taskNo: this.data.task.taskNo,
          localId,
          filePath: saved.filePath,
          fileSize: saved.fileSize,
          sizeText: fileSize(saved.fileSize),
          duration: seconds,
          createdAt: Date.now(),
          checkIn: this.data.checkIn
        }
        this.setData({
          phase: 'recorded',
          seconds,
          timeText: clock(seconds),
          localRecording,
          hasUploadedBefore: false
        })
        this.savePending(localRecording)
      } catch (error) {
        this.setData({ phase: 'idle' })
        wx.showModal({ title: '录音未能保存', content: error.message, showCancel: false })
      }
    })

    this.recorder.onError((error) => {
      this.clearTimer()
      if (this.startWatchdog) clearTimeout(this.startWatchdog)
      if (this.data.phase === 'starting') {
        this.handleRecordStartError(error)
        return
      }
      this.setData({ phase: this.data.localRecording ? 'recorded' : 'idle' })
      const rawMessage = (error && (error.errMsg || error.message)) || '未知错误'
      const denied = /auth|authorize|permission|deny/i.test(rawMessage)
      wx.showModal({
        title: denied ? '需要麦克风权限' : '录音中断',
        content: denied
          ? `请在设置中允许使用麦克风，再返回继续录制。\n${rawMessage}`
          : `请保持小程序在前台，并检查麦克风后重试。\n${rawMessage}`,
        confirmText: denied ? '去设置' : '知道了',
        showCancel: denied,
        success: result => { if (denied && result.confirm) wx.openSetting() }
      })
    })
  },

  bindPlayer() {
    this.player.onEnded(() => this.setData({ playing: false }))
    this.player.onStop(() => this.setData({ playing: false }))
    this.player.onError(() => {
      this.setData({ playing: false })
      wx.showToast({ title: '无法回听，请重新录制', icon: 'none' })
    })
  },

  updateLevels(frameBuffer) {
    const view = new DataView(frameBuffer)
    let sum = 0
    let count = 0
    for (let offset = 0; offset + 1 < view.byteLength; offset += 2) {
      const sample = view.getInt16(offset, true) / 32768
      sum += sample * sample
      count += 1
    }
    if (!count) return
    const rms = Math.sqrt(sum / count)
    const height = Math.round(18 + Math.min(1, rms * 5) * 78)
    const bars = [...this.data.bars.slice(1), height]
    this.setData({ bars })
  },

  clearTimer() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  },

  _checkInStorageKey(assignmentId) {
    return `collection_checkin_${assignmentId || 'single'}_${this.taskId || 0}`
  },

  _readCachedCheckIn(assignmentId) {
    if (!assignmentId) return null
    try {
      const cached = wx.getStorageSync(this._checkInStorageKey(assignmentId))
      if (!cached || !cached.timestamp) return null
      // 缓存有效期 8 小时，超过则认为失效
      if (Date.now() - cached.timestamp > 8 * 60 * 60 * 1000) {
        wx.removeStorageSync(this._checkInStorageKey(assignmentId))
        return null
      }
      return cached.checkIn
    } catch (e) {
      return null
    }
  },

  _saveCachedCheckIn(assignmentId, checkIn) {
    if (!assignmentId || !checkIn) return
    try {
      wx.setStorageSync(this._checkInStorageKey(assignmentId), {
        checkIn,
        timestamp: Date.now()
      })
    } catch (e) {}
  },

  async loadTask() {
    try {
      const result = await request(`/api/collection/tasks/${this.taskId}`)
      const pending = (wx.getStorageSync('pendingUploads') || []).slice().reverse().find(item => item.taskId === this.taskId)
      const assignmentId = result.task.assignmentId || null
      let checkIn = pending && pending.checkIn ? pending.checkIn : null
      let checkInCached = false
      if (!checkIn && assignmentId) {
        const cached = this._readCachedCheckIn(assignmentId)
        if (cached) {
          checkIn = cached
          checkInCached = true
        }
      }
      this.setData({
        task: result.task,
        uploadResult: result.task.recording,
        localRecording: pending || null,
        phase: pending ? 'recorded' : 'idle',
        seconds: pending ? pending.duration : 0,
        timeText: pending ? clock(pending.duration) : '00:00',
        hasUploadedBefore: Boolean(pending && pending.uploadFailed),
        checkIn,
        checkInCached,
        assignmentId
      })
      if (assignmentId) await this.loadAssignment(assignmentId)
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  async loadAssignment(assignmentId) {
    const result = await request(`/api/collection/assignments/${assignmentId}`)
    const assignment = result.assignment
    const tasks = assignment.tasks || []
    const current = tasks.find(task => task.id === this.taskId)
    const candidates = tasks.filter(task => task.id !== this.taskId && ['pending', 'rejected'].includes(task.status))
    const following = current ? candidates.filter(task => task.itemPosition > current.itemPosition) : candidates
    const next = following[0] || candidates[0]
    this.setData({ assignment, nextTaskId: next ? next.id : null })
  },

  async checkInLocation() {
    if (this.data.checkInLoading || !this.data.task) return
    this.setData({ checkInLoading: true })
    try {
      const location = await new Promise((resolve, reject) => {
        wx.getLocation({ type: 'wgs84', success: resolve, fail: reject })
      })
      const result = await request('/api/collection/profile/location', {
        method: 'POST',
        data: {
          task_id: this.taskId,
          latitude: location.latitude,
          longitude: location.longitude,
          accuracy: location.accuracy || 0
        }
      })
      const saved = result.profile && result.profile.location
      const checkIn = {
        latitude: Number(location.latitude).toFixed(6),
        longitude: Number(location.longitude).toFixed(6),
        accuracy: location.accuracy || 0,
        checkedAt: saved && saved.updatedAt ? saved.updatedAt : '刚刚'
      }
      this.setData({ checkIn, checkInCached: false })
      if (this.data.assignmentId) {
        this._saveCachedCheckIn(this.data.assignmentId, checkIn)
      }
      wx.showToast({ title: '现场签到已完成', icon: 'success' })
    } catch (error) {
      const message = error.errMsg || error.message || '签到失败'
      const denied = /auth|permission|deny/i.test(message)
      wx.showModal({
        title: denied ? '需要位置权限' : '现场签到未完成',
        content: denied ? '现场采集签到需要获取一次当前位置，请在设置中允许后返回重试。' : message,
        confirmText: denied ? '去设置' : '知道了',
        showCancel: denied,
        success: result => { if (denied && result.confirm) wx.openSetting() }
      })
    } finally {
      this.setData({ checkInLoading: false })
    }
  },

  startRecording() {
    if (!this.data.task || !['pending', 'rejected'].includes(this.data.task.status)) return
    if (!this.data.checkIn) {
      wx.showModal({ title: '请先现场签到', content: '到达采集点后完成现场采集签到，再开始录音。', showCancel: false })
      return
    }
    this.localId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
    this.setData({ phase: 'starting', localRecording: null, uploadResult: null, playing: false })
    try {
      wx.authorize({
        scope: 'scope.record',
        success: () => this.beginRecorder(),
        fail: error => this.handleRecordStartError(error)
      })
    } catch (error) {
      this.handleRecordStartError(error)
    }
  },

  beginRecorder() {
    try {
      this.recorder.start({
        duration: config.maxDurationSeconds * 1000,
        sampleRate: config.sampleRate,
        numberOfChannels: 1,
        frameSize: 4,
        format: 'PCM'
      })
      this.startWatchdog = setTimeout(() => {
        if (this.data.phase !== 'starting') return
        this.setData({ phase: 'idle' })
        wx.showModal({
          title: '录音未能启动',
          content: '设备没有返回录音启动结果。请确认微信已允许使用麦克风，并检查开发者工具基础库版本后重试。',
          showCancel: false
        })
      }, 5000)
    } catch (error) {
      this.handleRecordStartError(error)
    }
  },

  handleRecordStartError(error) {
    this.setData({ phase: this.data.localRecording ? 'recorded' : 'idle' })
    const rawMessage = (error && (error.errMsg || error.message)) || '未知错误'
    const denied = /auth|authorize|permission|deny/i.test(rawMessage)
    wx.showModal({
      title: denied ? '需要麦克风权限' : '录音启动失败',
      content: denied
        ? `请在设置中允许微信使用麦克风，然后返回重试。\n${rawMessage}`
        : `请检查微信版本、基础库和麦克风状态后重试。\n${rawMessage}`,
      confirmText: denied ? '去设置' : '知道了',
      showCancel: denied,
      success: result => { if (denied && result.confirm) wx.openSetting() }
    })
  },

  stopRecording() {
    if (this.data.phase === 'recording') this.recorder.stop()
  },

  togglePlay() {
    if (!this.data.localRecording) return
    if (this.data.playing) {
      this.player.stop()
      return
    }
    this.player.src = this.data.localRecording.filePath
    this.player.play()
    this.setData({ playing: true })
  },

  confirmRerecord() {
    wx.showModal({
      title: '重新录制这句乡音？',
      content: '当前录音会保留在本机任务队列中，新录音可单独上传。',
      confirmText: '重新录制',
      success: result => { if (result.confirm) this.startRecording() }
    })
  },

  savePending(recording) {
    const pending = wx.getStorageSync('pendingUploads') || []
    const next = pending.filter(item => item.localId !== recording.localId)
    next.push(recording)
    wx.setStorageSync('pendingUploads', next)
  },

  removePending(localId) {
    const pending = wx.getStorageSync('pendingUploads') || []
    wx.setStorageSync('pendingUploads', pending.filter(item => item.localId !== localId))
  },

  async uploadRecording() {
    const recording = this.data.localRecording
    if (!recording || this.data.phase === 'uploading') return
    if (recording.duration < 2) {
      wx.showToast({ title: '有效录音至少需要 2 秒', icon: 'none' })
      return
    }
    this.setData({ phase: 'uploading', hasUploadedBefore: true })
    try {
      const system = wx.getSystemInfoSync()
      const result = await upload('/api/collection/recordings', {
        filePath: recording.filePath,
        formData: {
          task_id: String(this.taskId),
          local_id: recording.localId,
          device_info: JSON.stringify({
            app: 'XR方言留声机',
            platform: system.platform,
            model: system.model,
            system: system.system,
            wechatVersion: system.version,
            sdkVersion: system.SDKVersion,
            sampleRate: config.sampleRate,
            format: 'PCM',
            collectionCheckIn: recording.checkIn || this.data.checkIn || null
          })
        }
      })
      this.removePending(recording.localId)
      this.setData({
        task: result.task,
        uploadResult: result.recording,
        localRecording: null,
        phase: 'idle',
        playing: false
      })
      if (result.task.assignmentId) await this.loadAssignment(result.task.assignmentId)
      if (result.task.status === 'submitted') {
        wx.showToast({ title: '上传成功，机检完成', icon: 'success' })
      } else {
        wx.showModal({ title: '机检发现需要调整的地方', content: '请查看页面中的原因，调整后再录一次。', showCancel: false })
      }
    } catch (error) {
      const failed = { ...recording, uploadFailed: true }
      this.savePending(failed)
      this.setData({ phase: 'recorded', localRecording: failed })
      wx.showModal({ title: '上传未成功', content: error.message, showCancel: false })
    }
  },

  toggleStandard() {
    this.setData({ showStandard: !this.data.showStandard })
  },

  goNext() {
    if (!this.data.nextTaskId || this.data.nextTaskId === this.taskId) return
    wx.redirectTo({ url: `/pages/record/record?id=${this.data.nextTaskId}` })
  },

  goBack() {
    const pages = getCurrentPages()
    if (pages.length > 1) wx.navigateBack()
    else wx.switchTab({ url: '/pages/tasks/tasks' })
  }
})
