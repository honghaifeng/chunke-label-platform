function pad(value) {
  return String(value).padStart(2, '0')
}

function clock(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0))
  return `${pad(Math.floor(value / 60))}:${pad(value % 60)}`
}

function duration(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0))
  if (value < 60) return `${value}秒`
  const hours = Math.floor(value / 3600)
  const minutes = Math.round((value % 3600) / 60)
  return hours ? `${hours}小时${minutes ? `${minutes}分` : ''}` : `${Math.floor(value / 60)}分${value % 60 ? `${value % 60}秒` : ''}`
}

function fileSize(bytes) {
  const value = Number(bytes) || 0
  return value > 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)}MB` : `${Math.ceil(value / 1024)}KB`
}

module.exports = { clock, duration, fileSize }
