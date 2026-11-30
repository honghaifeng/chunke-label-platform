<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { fmtTime } from '@/api/state'
import { vendorApi } from '@/api/vendor'
import { toast } from '@/composables/toast'

const route = useRoute()
const router = useRouter()
const pid = Number(route.params.pid)

const recording = ref(false)
const uploading = ref(false)
const seconds = ref(0)
const records = ref<{ name: string; duration: number; at: string }[]>([])
const deviceLabel = ref('默认麦克风')

let timer: number | null = null
let startedAt = 0
let audioCtx: AudioContext | null = null
let processor: ScriptProcessorNode | null = null
let sourceNode: MediaStreamAudioSourceNode | null = null
let stream: MediaStream | null = null
let buffers: Float32Array[] = []
let deviceId: string | undefined

const wave = computed(() =>
  Array.from({ length: 64 }).map((_, i) => 8 + Math.abs(Math.sin(i * 1.7 + seconds.value)) * 26)
)

async function loadHistory() {
  try {
    const { tasks } = await vendorApi.projectTasks(pid)
    records.value = tasks
      .filter((t: any) => t.mediaType === 'audio')
      .slice(0, 10)
      .map((t: any) => ({
        name: t.name || (t.mediaUrl || '').split('/').pop() || `录音 ${t.id}`,
        duration: t.duration || 0,
        at: t.updatedAt || t.createdAt || ''
      }))
  } catch {
    records.value = []
  }
}

onMounted(loadHistory)

function resample(data: Float32Array, from: number, to: number) {
  if (from === to) return data
  const ratio = from / to
  const out = new Float32Array(Math.max(1, Math.floor(data.length / ratio)))
  for (let i = 0; i < out.length; i += 1) {
    const pos = i * ratio
    const i0 = Math.floor(pos)
    const i1 = Math.min(i0 + 1, data.length - 1)
    const t = pos - i0
    out[i] = data[i0] * (1 - t) + data[i1] * t
  }
  return out
}

/** 生成 16kHz / 单声道 / 16bit PCM WAV */
function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  let offset = 44
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, v < 0 ? v * 0x8000 : v * 0x7fff, true)
    offset += 2
  }
  return buffer
}

async function start() {
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('当前浏览器不支持录音，请使用 Chrome / Edge', 'err')
    return
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId ? { deviceId: { exact: deviceId } } : true
    })
  } catch {
    toast('无法访问麦克风，请检查浏览器权限', 'err')
    return
  }
  audioCtx = new AudioContext()
  sourceNode = audioCtx.createMediaStreamSource(stream)
  processor = audioCtx.createScriptProcessor(4096, 1, 1)
  buffers = []
  processor.onaudioprocess = (e) => {
    buffers.push(new Float32Array(e.inputBuffer.getChannelData(0)))
  }
  sourceNode.connect(processor)
  processor.connect(audioCtx.destination)
  recording.value = true
  startedAt = Date.now()
  seconds.value = 0
  timer = window.setInterval(() => {
    seconds.value = Math.floor((Date.now() - startedAt) / 1000)
  }, 200)
}

function stop() {
  recording.value = false
  if (timer) clearInterval(timer)
  timer = null
  const rate = audioCtx?.sampleRate || 48000
  try {
    processor?.disconnect()
    sourceNode?.disconnect()
    audioCtx?.close()
  } catch {
    /* ignore */
  }
  processor = null
  sourceNode = null
  audioCtx = null
  stream?.getTracks().forEach((t) => t.stop())
  stream = null
  const total = buffers.reduce((sum, b) => sum + b.length, 0)
  const duration = seconds.value
  seconds.value = 0
  if (!total) {
    toast('没有录到有效音频', 'err')
    return
  }
  const merged = new Float32Array(total)
  let offset = 0
  buffers.forEach((b) => {
    merged.set(b, offset)
    offset += b.length
  })
  buffers = []
  const wav = encodeWav(resample(merged, rate, 16000), 16000)
  void upload(new Blob([wav], { type: 'audio/wav' }), duration)
}

function toggle() {
  if (recording.value) stop()
  else start()
}

async function upload(blob: Blob, duration: number) {
  uploading.value = true
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const file = new File([blob], `录音_${stamp}.wav`, { type: 'audio/wav' })
  try {
    const resp = await vendorApi.importRecordings(pid, [file], `页面录音 ${stamp}（${duration}s）`)
    toast(`录音已保存，已生成 ${resp.count} 条标注任务`, 'ok')
    await loadHistory()
  } catch (e) {
    toast((e as Error).message || '录音上传失败', 'err')
  } finally {
    uploading.value = false
  }
}

async function switchDevice() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const inputs = devices.filter((d) => d.kind === 'audioinput')
    if (inputs.length <= 1) {
      toast('未检测到其它麦克风设备', 'info')
      return
    }
    const idx = inputs.findIndex((d) => d.deviceId === deviceId)
    const next = inputs[(idx + 1) % inputs.length]
    deviceId = next.deviceId
    deviceLabel.value = next.label || `麦克风 ${idx + 2}`
    toast(`已切换到 ${deviceLabel.value}，下次录音生效`, 'ok')
  } catch {
    toast('无法枚举麦克风设备', 'err')
  }
}

onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
  try {
    processor?.disconnect()
    sourceNode?.disconnect()
    audioCtx?.close()
  } catch {
    /* ignore */
  }
  stream?.getTracks().forEach((t) => t.stop())
})
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>页面录音</h1>
      <span class="sub">在浏览器内直接录制音频并上传到标注数据</span>
      <div class="spacer"></div>
      <button class="btn" @click="router.push(`/vendor/project/${pid}/recordings/folder-upload`)">上传整个文件夹</button>
      <button class="btn" @click="router.push(`/vendor/project/${pid}/recordings`)">返回数据管理</button>
    </div>

    <div class="panel">
      <div class="panel-body rec-box">
        <div class="mic" :class="{ on: recording }">●</div>
        <div class="rec-time mono">{{ fmtTime(seconds) }}</div>
        <div class="rec-wave">
          <span v-for="(h, i) in wave" :key="i" :style="{ height: h + 'px' }"></span>
        </div>
        <div class="flex gap8">
          <button class="btn primary" style="height: 34px; width: 120px" :disabled="uploading" @click="toggle">
            {{ uploading ? '上传中…' : recording ? '停止并保存' : '开始录音' }}
          </button>
          <button class="btn" style="height: 34px" :disabled="recording" @click="switchDevice">切换设备</button>
        </div>
        <div class="muted" style="font-size: 12px; margin-top: 10px">
          当前设备：{{ deviceLabel }} · 录音格式 WAV · 采样率 16kHz · 单声道，保存后作为音频任务导入当前项目。
        </div>
      </div>
    </div>

    <div class="panel" style="margin-top: 14px">
      <div class="panel-head"><h2>最近录音</h2><div class="spacer"></div><span class="muted" style="font-size: 12px">{{ records.length }} 条</span></div>
      <table v-if="records.length" class="table">
        <thead><tr><th>文件名</th><th style="width: 120px">时长</th><th style="width: 180px">更新时间</th><th style="width: 120px">操作</th></tr></thead>
        <tbody>
          <tr v-for="r in records" :key="r.name + r.at">
            <td class="mono">{{ r.name }}</td>
            <td class="mono">{{ fmtTime(r.duration) }}</td>
            <td class="muted">{{ r.at }}</td>
            <td><button class="btn sm ghost" @click="router.push(`/vendor/project/${pid}/recordings`)">去数据管理</button></td>
          </tr>
        </tbody>
      </table>
      <div v-else class="empty">
        <p class="empty-title">暂无录音</p>
        <p class="empty-sub">点击「开始录音」后，文件会自动导入当前项目并出现在标注数据管理里。</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rec-box { display: flex; flex-direction: column; align-items: center; padding: 36px 16px; }
.mic { width: 56px; height: 56px; border-radius: 50%; background: #f2f3f5; color: var(--ink-4); display: grid; place-items: center; font-size: 18px; }
.mic.on { background: var(--brand-weak); color: var(--brand); animation: pulse 1.1s infinite; }
@keyframes pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(225,37,27,.25); } 50% { box-shadow: 0 0 0 10px rgba(225,37,27,0); } }
.rec-time { font-size: 28px; margin: 14px 0; }
.rec-wave { display: flex; align-items: center; gap: 3px; height: 44px; margin-bottom: 18px; }
.rec-wave span { width: 3px; background: #f2c3bf; border-radius: 2px; }
.empty { padding: 34px 16px 40px; text-align: center; }
.empty-title { font-size: 13px; color: var(--ink-2); margin: 0 0 4px; }
.empty-sub { font-size: 12px; color: var(--ink-3); margin: 0; }
</style>
