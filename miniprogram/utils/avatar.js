const config = require('../config')

function withToken(path) {
  if (!path) return ''
  return `${config.apiBaseUrl}${path}?token=${encodeURIComponent(wx.getStorageSync('accessToken'))}&t=${Date.now()}`
}

module.exports = { withToken }
