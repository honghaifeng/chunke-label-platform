const assert = require('assert')
const path = require('path')

const root = path.resolve(__dirname, '..')
const results = []
const navigation = []
const notices = []
let requestHandler
let uploadHandler
let recorder

function log(name) {
  results.push(name)
  console.log(`PASS ${name}`)
}

function createWx() {
  const storage = new Map()
  const files = new Map()
  const wx = {
    env: { USER_DATA_PATH: '/tmp' },
    request(options) {
      const result = requestHandler(options.url, options.method || 'GET', options.data || {})
      if (result.statusCode >= 200 && result.statusCode < 300) options.success(result)
      else if (result.statusCode) options.success(result)
      else options.fail({ errMsg: 'request:fail timeout' })
    },
    uploadFile(options) {
      const result = uploadHandler(options)
      options.success({ statusCode: result.statusCode, data: JSON.stringify(result.data) })
    },
    getStorageSync(key) { return storage.get(key) },
    setStorageSync(key, value) { storage.set(key, value) },
    removeStorageSync(key) { storage.delete(key) },
    reLaunch(options) { navigation.push(['reLaunch', options.url]) },
    navigateTo(options) { navigation.push(['navigateTo', options.url]) },
    redirectTo(options) { navigation.push(['redirectTo', options.url]) },
    switchTab(options) { navigation.push(['switchTab', options.url]) },
    navigateBack() { navigation.push(['navigateBack']) },
    showToast(options) { notices.push(['toast', options.title]) },
    showModal(options) {
      notices.push(['modal', options.title, options.content])
      if (options.success) options.success({ confirm: true, cancel: false })
    },
    login(options) { options.success({ code: 'test-wx-code' }) },
    authorize(options) { options.success() },
    openSetting() {},
    vibrateShort() {},
    stopPullDownRefresh() {},
    setNavigationBarTitle() {},
    getSystemInfoSync() { return { platform: 'devtools', model: 'TestPhone', system: 'TestOS', version: '1.0', SDKVersion: '3.8.12' } },
    getRecorderManager() { return recorder },
    createInnerAudioContext() {
      return { src: '', play() {}, stop() {}, destroy() {}, onEnded() {}, onStop() {}, onError() {} }
    },
    getFileSystemManager() {
      return {
        readFile(options) { options.success({ data: files.get(options.filePath) || new ArrayBuffer(64000) }) },
        writeFile(options) { files.set(options.filePath, options.data); options.success() },
        unlink(options) { files.delete(options.filePath); if (options.success) options.success() }
      }
    },
    getCurrentPages() { return [{}] }
  }
  return wx
}

function createPage(relativePath) {
  global.wx = createWx()
  const fullPath = path.join(root, relativePath)
  delete require.cache[require.resolve(fullPath)]
  let definition
  global.Page = value => { definition = value }
  require(fullPath)
  const page = { ...definition, data: JSON.parse(JSON.stringify(definition.data)) }
  page.setData = function setData(update) {
    for (const [key, value] of Object.entries(update)) {
      const parts = key.split('.')
      let target = this.data
      while (parts.length > 1) {
        const part = parts.shift()
        if (!target[part]) target[part] = {}
        target = target[part]
      }
      target[parts[0]] = value
    }
  }
  return page
}

function response(data, statusCode = 200) { return { statusCode, data } }
function jsonResponse(data, statusCode = 200) { return response(data, statusCode) }

async function testLoginAndOnboarding() {
  requestHandler = url => {
    if (url.endsWith('/auth/wechat')) return jsonResponse({
      accessToken: 'token-a', user: { id: 9, name: '方言发音人' }, profile: { avatarUrl: '', consentGiven: false }
    })
    throw new Error(url)
  }
  const login = createPage('pages/login/login.js')
  await login.wechatLogin()
  assert(navigation.some(item => item[1] === '/pages/home/home'))
  log('微信登录后不强制资料引导，直接进入首页')

  requestHandler = (url, method, data) => {
    if (url.endsWith('/profile') && method === 'PUT') return jsonResponse({ profile: { avatarUrl: '/avatar', consentGiven: true } })
    throw new Error(`${method} ${url}`)
  }
  uploadHandler = () => response({ avatarUrl: '/avatar' })
  const onboarding = createPage('pages/onboarding/onboarding.js')
  await onboarding.completeSetup()
  assert(notices.some(item => item[0] === 'toast' && item[1].includes('头像')))
  onboarding.setData({ avatarUrl: '/tmp/avatar.png', nickname: '乡音用户', consentGiven: true })
  await onboarding.completeSetup()
  assert(navigation.some(item => item[1] === '/pages/home/home'))
  assert.strictEqual(global.wx.getStorageSync('currentUser').name, '乡音用户')
  log('首次头像昵称授权保存后进入首页')
}

async function testTaskClaims() {
  const tasks = createPage('pages/tasks/tasks.js')
  tasks.ensureConsent = async () => true
  requestHandler = url => jsonResponse(url.includes('/batches/')
    ? { assignment: { assignmentId: 66 } }
    : { task: { id: 5 } })
  tasks.setData({ visibleTasks: [{ uid: 'task-5', id: 5, kind: 'task', claimable: true }] })
  await tasks.openTask({ currentTarget: { dataset: { id: 'task-5' } } })
  assert(navigation.some(item => item[1] === '/pages/record/record?id=5'))
  tasks.setData({ visibleTasks: [{ uid: 'batch-7', batchId: 7, kind: 'batch', claimable: true }] })
  await tasks.openTask({ currentTarget: { dataset: { id: 'batch-7' } } })
  assert(navigation.some(item => item[1] === '/pages/batch/batch?id=66'))
  log('公开单条任务与整套任务领取及跳转')
}

async function testGuestBrowsing() {
  const appConfig = JSON.parse(require('fs').readFileSync(path.join(root, 'app.json'), 'utf8'))
  assert.strictEqual(appConfig.pages[0], 'pages/home/home')
  requestHandler = url => {
    if (url.endsWith('/public/tasks')) return jsonResponse({ items: [{ id: 7, taskNo: 'PUB-7', promptText: '我先回家。', dialect: '西南官话', region: '湖北省 · 宜昌市', district: '兴山县', scenario: '语料包采集', recommendedSeconds: 5, status: 'pending', statusLabel: '待录制' }] })
    if (url.endsWith('/public/batches')) return jsonResponse({ items: [{ id: 3, batchNo: 'BATCH-3', title: '公开批次', dialect: '西南官话', scenario: '语料包采集', textCount: 2, copiesRequired: 3, remainingSeats: 2, approvedRecordings: 1, targetRecordings: 6 }] })
    throw new Error(`guest browsing must not request protected APIs: ${url}`)
  }
  const home = createPage('pages/home/home.js')
  home.onShow()
  assert.strictEqual(home.data.guestMode, true)
  assert.strictEqual(home.data.loading, false)
  const tasks = createPage('pages/tasks/tasks.js')
  tasks.onShow()
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(tasks.data.guestMode, true)
  assert.strictEqual(tasks.data.allTasks.length, 2)
  assert(tasks.data.visibleTasks.some(item => item.promptText === '我先回家。'))
  assert(tasks.data.visibleTasks.some(item => item.title === '公开批次'))
  await tasks.openTask({ currentTarget: { dataset: { id: 'batch-3' } } })
  assert.strictEqual(await tasks.ensureConsent(), false)
  const profile = createPage('pages/profile/profile.js')
  profile.onShow()
  assert.strictEqual(profile.data.guestMode, true)

  global.wx.setStorageSync('accessToken', 'token-guest')
  requestHandler = url => {
    if (url.endsWith('/overview')) return jsonResponse({
      user: { name: '方言发音人', avatarUrl: '' },
      profile: { consentGiven: true, gender: 'female', ageGroup: 'young', province: '湖北省', city: '宜昌市', district: '兴山县', dialect: '西南官话' }
    })
    throw new Error(url)
  }
  assert.strictEqual(await tasks.ensureConsent(), false)
  assert(notices.some(item => item[0] === 'modal' && item[2].includes('头像') && item[2].includes('昵称')))
  requestHandler = url => {
    if (url.endsWith('/overview')) return jsonResponse({
      user: { name: '乡音用户', avatarUrl: '/avatar' },
      profile: { consentGiven: true, gender: 'female', ageGroup: 'young', province: '湖北省', city: '宜昌市', district: '兴山县', dialect: '西南官话' }
    })
    throw new Error(url)
  }
  assert.strictEqual(await tasks.ensureConsent(), true)
  log('游客可浏览首页我的和真实公开任务，领取时才检查登录和头像昵称')
}

function createRecorder() {
  const callbacks = {}
  return {
    callbacks,
    start(options) { this.options = options },
    stop() {},
    onStart(callback) { callbacks.start = callback },
    onStop(callback) { callbacks.stop = callback },
    onError(callback) { callbacks.error = callback },
    onFrameRecorded(callback) { callbacks.frame = callback }
  }
}

async function testRecording() {
  const page = createPage('pages/record/record.js')
  recorder = createRecorder()
  page.recorder = recorder
  page.setData({ phase: 'starting' })
  page.beginRecorder()
  clearTimeout(page.startWatchdog)
  assert.strictEqual(recorder.options.format, 'PCM')
  assert.strictEqual(recorder.options.sampleRate, 16000)
  assert.strictEqual(recorder.options.numberOfChannels, 1)
  assert.strictEqual(recorder.options.frameSize, 4)
  assert.strictEqual(Object.hasOwn(recorder.options, 'encodeBitRate'), false)
  log('录音参数为 PCM 16kHz 单声道且无非法码率')

  page.taskId = 1
  page.setData({
    task: { id: 1, taskNo: 'T1', status: 'pending' },
    checkIn: { latitude: '31.230400', longitude: '121.473700', accuracy: 25, checkedAt: '2026-12-05 10:00:00' }
  })
  page.bindRecorder()
  recorder.callbacks.start()
  assert.strictEqual(page.data.phase, 'recording')
  const buffer = new ArrayBuffer(4000)
  const view = new DataView(buffer)
  for (let index = 0; index < view.byteLength; index += 2) view.setInt16(index, 12000, true)
  page.updateLevels(buffer)
  assert(Math.max(...page.data.bars) > 80)
  recorder.callbacks.stop({ tempFilePath: '/tmp/source.pcm' })
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(page.data.phase, 'recorded')
  assert.strictEqual(page.data.localRecording.duration, 2)
  assert.strictEqual(global.wx.getStorageSync('pendingUploads').length, 1)
  log('真实音量波形、PCM 转 WAV 和本机待上传保存')

  uploadHandler = options => {
    const deviceInfo = JSON.parse(options.formData.device_info)
    assert.strictEqual(deviceInfo.collectionCheckIn.latitude, '31.230400')
    assert.strictEqual(deviceInfo.collectionCheckIn.checkedAt, '2026-12-05 10:00:00')
    return response({
      task: { id: 1, status: 'submitted' },
      recording: { id: 10, issues: [] }
    })
  }
  await page.uploadRecording()
  assert.strictEqual(page.data.task.status, 'submitted')
  assert.strictEqual(global.wx.getStorageSync('pendingUploads').length, 0)
  log('录音上传成功后清除待上传记录')

  page.setData({ phase: 'recorded', localRecording: page.data.localRecording || {
    taskId: 1, taskNo: 'T1', localId: 'rec_failed', filePath: '/tmp/failed.wav', duration: 3, fileSize: 96044
  } })
  const failed = { ...page.data.localRecording }
  uploadHandler = () => response({ detail: '网络中断' }, 500)
  await page.uploadRecording()
  const pending = global.wx.getStorageSync('pendingUploads')
  assert.strictEqual(pending.length, 1)
  assert.strictEqual(pending[0].uploadFailed, true)
  assert.strictEqual(pending[0].localId, failed.localId)
  log('上传失败保留原始录音和重试状态')
}

async function testUploadCenter() {
  const page = createPage('pages/uploads/uploads.js')
  const items = [
    { taskId: 1, taskNo: 'A', localId: 'rec_a', filePath: '/tmp/a.wav', duration: 2, sizeText: '64KB' },
    { taskId: 2, taskNo: 'B', localId: 'rec_b', filePath: '/tmp/b.wav', duration: 3, sizeText: '96KB' }
  ]
  global.wx.setStorageSync('pendingUploads', items)
  page.refresh()
  uploadHandler = options => options.formData.local_id === 'rec_a'
    ? response({ task: { status: 'submitted' }, recording: {} })
    : response({ detail: '失败' }, 500)
  await page.retryAll()
  const remaining = global.wx.getStorageSync('pendingUploads')
  assert.strictEqual(remaining.length, 1)
  assert.strictEqual(remaining[0].localId, 'rec_b')
  assert.strictEqual(remaining[0].uploadFailed, true)
  page.removeRecording({ currentTarget: { dataset: { id: 'rec_b' } } })
  assert.strictEqual(global.wx.getStorageSync('pendingUploads').length, 0)
  log('待上传中心批量重传、失败保留和删除')
}

async function testWalletPayment() {
  const walletTemplate = require('fs').readFileSync(path.join(root, 'pages/wallet/wallet.wxml'), 'utf8')
  const withdrawTemplate = require('fs').readFileSync(path.join(root, 'pages/withdraw/withdraw.wxml'), 'utf8')
  const requiredRules = [
    '可提现额度', '最低金额', '每日提现次数', '提现时间', '到账时间',
    '10 方言币', '¥0.10', '平台不另设门槛', '不限次数', '全天可申请',
    '审核预计 1～3 个工作日', '非即时到账', '提现手续费', '本人实名', '24 小时', '微信立即执行转账'
  ]
  requiredRules.forEach(rule => assert(withdrawTemplate.includes(rule), `独立提现页缺少规则：${rule}`))
  assert(walletTemplate.includes('0.10 元起提') && walletTemplate.includes('/pages/withdraw/withdraw') === false)
  const page = createPage('pages/wallet/wallet.js')
  requestHandler = (url, method) => {
    if (url.endsWith('/payments/wallet')) return jsonResponse({ tokenBalance: 100, tokenAvailable: 100, tokenFrozen: 0, tokenSettled: 0, ledger: [] })
    if (url.endsWith('/payments/withdrawals') && method === 'GET') return jsonResponse({ items: [] })
    if (url.endsWith('/payments/virtual/recharge')) return jsonResponse({ orderId: 'ORDER1', virtualParams: { signData: '{}', paySig: 'sig', signature: 'session', mode: 'short_series_coin' } })
    if (url.endsWith('/payments/orders/ORDER1')) return jsonResponse({ order: { status: 'paid' } })
    throw new Error(`${method} ${url}`)
  }
  global.wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'release' } })
  global.wx.requestVirtualPayment = options => {
    assert.strictEqual(options.mode, 'short_series_coin')
    options.success()
  }
  await page.loadWallet()
  assert.strictEqual(page.data.balanceText, '100')
  await page.recharge()
  assert.notStrictEqual(page.data.paying, true)
  requestHandler = (url, method) => {
    if (url.endsWith('/payments/wallet')) return jsonResponse({ tokenBalance: 100, tokenAvailable: 100, tokenFrozen: 0, tokenSettled: 0, ledger: [] })
    if (url.endsWith('/payments/withdrawals') && method === 'GET') return jsonResponse({ items: [{ id: 'W1', status: 'transferring', packageInfo: 'transfer-package', openId: 'openid-test', tokenAmount: 100 }] })
    if (url.endsWith('/payments/withdrawals/W1')) return jsonResponse({ withdrawal: { status: 'paid' } })
    if (url.endsWith('/payments/withdraw')) return jsonResponse({ withdrawal: { id: 'W1', status: 'pending_review' } })
    throw new Error(`${method} ${url}`)
  }
  let merchantCalls = 0
  global.wx.requestMerchantTransfer = options => {
    merchantCalls += 1
    assert.strictEqual(options.package, 'transfer-package')
    options.success()
  }
  page.openWithdraw()
  assert(navigation.some(item => item[0] === 'navigateTo' && item[1] === '/pages/withdraw/withdraw'))
  const withdrawal = createPage('pages/withdraw/withdraw.js')
  withdrawal.setData({ availableText: '9', availableYuan: '0.09' })
  withdrawal.syncAmount('9')
  assert.strictEqual(withdrawal.data.canSubmit, false)
  assert(withdrawal.data.amountHint.includes('不足'))
  withdrawal.setData({ availableText: '100', availableYuan: '1.00' })
  withdrawal.syncAmount('100')
  assert.strictEqual(withdrawal.data.canSubmit, true)
  assert.strictEqual(withdrawal.data.withdrawYuan, '1.00')
  withdrawal.onWithdrawInput({ detail: { value: '50' } })
  assert.strictEqual(withdrawal.data.withdrawYuan, '0.50')
  withdrawal.withdrawAll()
  assert.strictEqual(withdrawal.data.withdrawAmount, '100')
  await withdrawal.requestWithdrawal()
  assert.strictEqual(withdrawal.data.submitted, true)
  assert.strictEqual(withdrawal.data.withdrawalId, 'W1')
  withdrawal.goRecords()
  assert(navigation.some(item => item[0] === 'navigateBack'))
  global.wx.requestMerchantTransfer = options => {
    merchantCalls += 1
    assert.strictEqual(options.package, 'transfer-package')
    options.success()
  }
  await page.confirmReceive({ currentTarget: { dataset: { item: { id: 'W1', packageInfo: 'transfer-package', openId: 'openid-test' } } } })
  assert.strictEqual(merchantCalls, 1)
  await page.confirmReceive({ currentTarget: { dataset: { item: { id: 'W1', openId: 'openid-test' } } } })
  assert.strictEqual(merchantCalls, 1, '查询收款不应重复调起微信确认页')
  log('独立提现页申请、状态反馈与微信确认收款')
}

async function testLocation() {
  const page = createPage('pages/record/record.js')
  recorder = createRecorder()
  page.recorder = recorder
  page.taskId = 1
  page.setData({ task: { id: 1, taskNo: 'T1', status: 'pending' } })
  page.startRecording()
  assert.strictEqual(page.data.phase, 'idle')
  requestHandler = (url, method, data) => {
    if (url.endsWith('/profile/location') && method === 'POST') {
      assert.strictEqual(data.task_id, 1)
      assert.strictEqual(data.latitude, 31.2304)
      return jsonResponse({ profile: {
        location: { latitude: data.latitude, longitude: data.longitude, accuracy: data.accuracy, updatedAt: '2026-12-05 10:00:00' }
      } })
    }
    throw new Error(`${method} ${url}`)
  }
  global.wx.getLocation = options => options.success({ latitude: 31.2304, longitude: 121.4737, accuracy: 25 })
  await page.checkInLocation()
  assert.strictEqual(page.data.checkIn.latitude, '31.230400')
  assert.strictEqual(page.data.checkIn.checkedAt, '2026-12-05 10:00:00')
  page.startRecording()
  assert.strictEqual(page.data.phase, 'starting')
  clearTimeout(page.startWatchdog)

  const profile = createPage('pages/profile/profile.js')
  profile.setProfile({ location: { latitude: 31.2304, longitude: 121.4737, accuracy: 25, updatedAt: '2026-12-05 10:00:00' } })
  assert(profile.data.locationText.includes('31.230400'))
  assert(profile.data.locationUpdatedAt.includes('25'))
  log('现场签到后才能录音，定位保存并在个人中心展示')
}

function testAvatarAndUpdates() {
  const avatar = require('../utils/avatar')
  global.wx = createWx()
  global.wx.setStorageSync('accessToken', 'secret-token')
  const url = avatar.withToken('/api/collection/profile/avatar')
  assert(url.startsWith('https://label.tmpchunke.com/'))
  assert(url.includes('token=secret-token'))
  log('头像地址携带正式域名和登录令牌')

  let appDefinition
  let ready
  let applied = false
  global.App = definition => { appDefinition = definition }
  global.wx = createWx()
  global.wx.getUpdateManager = () => ({
    onUpdateReady(callback) { ready = callback },
    onUpdateFailed() {},
    applyUpdate() { applied = true }
  })
  require('../app.js')
  appDefinition.onLaunch()
  ready()
  assert.strictEqual(applied, true)
  log('新版本就绪后提示并应用更新')
}

function testPaymentEntryVisibility() {
  const config = require('../config')
  assert.strictEqual(config.enablePaymentFeatures, true)
  const template = require('fs').readFileSync(path.join(root, 'pages/profile/profile.wxml'), 'utf8')
  assert.strictEqual(template.split('wx:if="{{enablePaymentFeatures}}"').length - 1, 2)
  const page = createPage('pages/profile/profile.js')
  assert.strictEqual(page.data.enablePaymentFeatures, true)
  assert(require('fs').existsSync(path.join(root, 'pages/wallet/wallet.js')))
  assert(require('fs').existsSync(path.join(root, 'pages/withdraw/withdraw.js')))
  const login = createPage('pages/login/login.js')
  assert.strictEqual(login.data.waveBars.length, 11)
  for (const directory of require('fs').readdirSync(path.join(root, 'pages'))) {
    const wxmlPath = path.join(root, 'pages', directory, `${directory}.wxml`)
    if (require('fs').existsSync(wxmlPath)) {
      assert(!require('fs').readFileSync(wxmlPath, 'utf8').includes('wx:for="{{['), `${wxmlPath} 不应直接使用数组字面量`)
    }
  }
  log('支付入口已开启且钱包提现代码完整保留，WXML 无数组字面量渲染')
}

async function main() {
  global.getApp = () => ({ globalData: {} })
  await testLoginAndOnboarding()
  await testTaskClaims()
  await testGuestBrowsing()
  await testRecording()
  await testUploadCenter()
  await testWalletPayment()
  testPaymentEntryVisibility()
  await testLocation()
  testAvatarAndUpdates()
  console.log(`\n${results.length} 项小程序交互测试全部通过`)
}

main().catch(error => {
  console.error('FAIL', error)
  process.exit(1)
})
