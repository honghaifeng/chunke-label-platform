function writeText(view, offset, text) {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index))
  }
}

function pcmToWav(pcmBuffer, sampleRate) {
  const channels = 1
  const bitDepth = 16
  const bytesPerSample = bitDepth / 8
  const wavBuffer = new ArrayBuffer(44 + pcmBuffer.byteLength)
  const view = new DataView(wavBuffer)
  writeText(view, 0, 'RIFF')
  view.setUint32(4, 36 + pcmBuffer.byteLength, true)
  writeText(view, 8, 'WAVE')
  writeText(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * bytesPerSample, true)
  view.setUint16(32, channels * bytesPerSample, true)
  view.setUint16(34, bitDepth, true)
  writeText(view, 36, 'data')
  view.setUint32(40, pcmBuffer.byteLength, true)
  new Uint8Array(wavBuffer, 44).set(new Uint8Array(pcmBuffer))
  return wavBuffer
}

function saveAsWav(tempFilePath, localId, sampleRate) {
  const fileSystem = wx.getFileSystemManager()
  const filePath = `${wx.env.USER_DATA_PATH}/${localId}.wav`
  return new Promise((resolve, reject) => {
    fileSystem.readFile({
      filePath: tempFilePath,
      success(readResult) {
        const wav = pcmToWav(readResult.data, sampleRate)
        fileSystem.writeFile({
          filePath,
          data: wav,
          success() { resolve({ filePath, fileSize: wav.byteLength }) },
          fail() { reject(new Error('录音保存失败，请检查手机存储空间')) }
        })
      },
      fail() { reject(new Error('无法读取录音文件，请重新录制')) }
    })
  })
}

module.exports = { pcmToWav, saveAsWav }
