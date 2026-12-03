const config = require('../config')

function redirectLogin() {
  wx.removeStorageSync('accessToken')
  wx.removeStorageSync('currentUser')
  wx.reLaunch({ url: '/pages/login/login' })
}

function apiError(statusCode, data) {
  const detail = data && data.detail
  const message = typeof detail === 'string' ? detail : '服务暂时不可用，请稍后重试'
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

function request(path, options = {}) {
  return new Promise((resolve, reject) => {
    const token = wx.getStorageSync('accessToken')
    wx.request({
      url: `${config.apiBaseUrl}${path}`,
      method: options.method || 'GET',
      data: options.data || {},
      timeout: 20000,
      header: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      success(response) {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(response.data)
          return
        }
        if (response.statusCode === 401 && !options.skipAuthRedirect) {
          redirectLogin()
        }
        reject(apiError(response.statusCode, response.data))
      },
      fail(error) {
        reject(new Error(error.errMsg && error.errMsg.includes('timeout') ? '连接服务器超时' : '无法连接服务器，请检查网络与服务地址'))
      }
    })
  })
}

function upload(path, options) {
  return new Promise((resolve, reject) => {
    const token = wx.getStorageSync('accessToken')
    wx.uploadFile({
      url: `${config.apiBaseUrl}${path}`,
      filePath: options.filePath,
      name: 'file',
      formData: options.formData,
      timeout: 120000,
      header: token ? { Authorization: `Bearer ${token}` } : {},
      success(response) {
        let data = {}
        try {
          data = JSON.parse(response.data)
        } catch (error) {
          reject(new Error('服务器返回了无法识别的结果'))
          return
        }
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(data)
          return
        }
        if (response.statusCode === 401) {
          redirectLogin()
        }
        reject(apiError(response.statusCode, data))
      },
      fail() {
        reject(new Error('上传中断，录音已保留，可在网络恢复后重试'))
      }
    })
  })
}

module.exports = { request, upload }
