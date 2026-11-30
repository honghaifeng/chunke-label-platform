<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { toast } from '@/composables/toast'

const route = useRoute()
const router = useRouter()
const pid = Number(route.params.pid)
const API_BASE = (import.meta.env.VITE_API_BASE as string) || ''

interface QueueItem { name: string; size: number; progress: number; file: File; done: boolean }

const files = ref<QueueItem[]>([])
const dragging = ref(false)
const uploading = ref(false)
const input = ref<HTMLInputElement | null>(null)
const AUDIO_RE = /\.(wav|mp3|m4a|flac|ogg|aac)$/i

function fmtSize(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function pick() {
  input.value?.click()
}

function onPick(e: Event) {
  const picked = Array.from((e.target as HTMLInputElement).files || [])
  add(picked)
}

function add(picked: File[]) {
  const audios = picked.filter((f) => AUDIO_RE.test(f.name))
  const skipped = picked.length - audios.length
  if (skipped) toast(`已忽略 ${skipped} 个非音频文件`, 'info')
  if (!audios.length) {
    if (!picked.length) return
    toast('请选择 wav / mp3 / m4a 等音频文件', 'err')
    return
  }
  const base = files.value.length
  files.value.push(...audios.map((f) => ({
    name: f.name, size: f.size, progress: 0, file: f, done: false
  })))
  upload(files.value.slice(base))
}

function upload(items: QueueItem[]) {
  const form = new FormData()
  form.set('project_id', String(pid))
  form.set('target', 'tasks')
  form.set('batch', `上传 ${new Date().toLocaleString('zh-CN', { hour12: false })}`)
  items.forEach((it) => form.append('files', it.file, it.name))

  uploading.value = true
  const xhr = new XMLHttpRequest()
  xhr.open('POST', `${API_BASE}/api/import`)
  xhr.withCredentials = true
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return
    const pct = Math.round((e.loaded / e.total) * 100)
    items.forEach((it) => (it.progress = pct))
  }
  xhr.onload = () => {
    uploading.value = false
    let data: any = null
    try {
      data = JSON.parse(xhr.responseText || 'null')
    } catch {
      data = null
    }
    if (xhr.status >= 200 && xhr.status < 300) {
      items.forEach((it) => { it.progress = 100; it.done = true })
      toast(`上传完成：已导入 ${data?.count ?? items.length} 个文件`, 'ok')
    } else {
      items.forEach((it) => (it.progress = 0))
      toast(data?.detail || `上传失败（${xhr.status}）`, 'err')
    }
  }
  xhr.onerror = () => {
    uploading.value = false
    toast('无法连接后端服务，请确认服务已启动', 'err')
  }
  xhr.send(form)
}

function drop(e: DragEvent) {
  e.preventDefault()
  dragging.value = false
  add(Array.from(e.dataTransfer?.files || []))
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>上传整个文件夹</h1>
      <span class="sub">支持批量导入音频文件夹，自动识别时长与格式</span>
      <div class="spacer"></div>
      <button class="btn" @click="router.push(`/vendor/project/${pid}/recordings/record`)">页面录音</button>
      <button class="btn" @click="router.push(`/vendor/project/${pid}/recordings`)">返回数据管理</button>
    </div>

    <input
      ref="input"
      type="file"
      multiple
      accept=".wav,.mp3,.m4a,.flac,.ogg,.aac,audio/*"
      style="display: none"
      @change="onPick"
    />

    <div
      class="drop"
      :class="{ dragging }"
      @dragover.prevent="dragging = true"
      @dragleave="dragging = false"
      @drop="drop"
      @click="pick"
    >
      <div class="drop-icon">⇧</div>
      <div style="font-size: 14px; margin-bottom: 6px">将文件夹拖拽到此处，或点击选择文件夹</div>
      <div class="muted" style="font-size: 12px">支持 wav / mp3 / m4a，单文件夹不超过 500 个文件</div>
      <button class="btn" style="margin-top: 14px" :disabled="uploading" @click.stop="pick">选择文件夹</button>
    </div>

    <div v-if="files.length" class="panel" style="margin-top: 14px">
      <div class="panel-head"><h2>上传队列</h2><div class="spacer"></div><span class="muted" style="font-size: 12px">{{ files.length }} 个文件</span></div>
      <table class="table">
        <thead><tr><th>文件名</th><th style="width: 110px">大小</th><th style="width: 200px">进度</th><th style="width: 100px">状态</th></tr></thead>
        <tbody>
          <tr v-for="f in files" :key="f.name">
            <td class="mono">{{ f.name }}</td>
            <td class="mono">{{ fmtSize(f.size) }}</td>
            <td>
              <div class="bar"><span :style="{ width: f.progress + '%' }"></span></div>
            </td>
            <td>
              <span class="tag" :class="f.done ? 'green' : 'blue'">{{ f.done ? '已完成' : '上传中' }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.drop {
  background: #fff; border: 1px dashed var(--line-strong); border-radius: var(--radius-lg);
  padding: 56px 16px; text-align: center; cursor: pointer; transition: all .16s;
}
.drop:hover, .drop.dragging { border-color: var(--primary); background: #f5f9ff; }
.drop-icon { font-size: 30px; color: var(--primary); margin-bottom: 10px; }
.bar { height: 6px; background: #f2f3f5; border-radius: 3px; overflow: hidden; width: 160px; }
.bar span { display: block; height: 100%; background: var(--primary); transition: width .12s linear; }
</style>
