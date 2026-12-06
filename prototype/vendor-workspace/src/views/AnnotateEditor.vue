<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'
import Waveform from '@/components/Waveform.vue'
import Modal from '@/components/Modal.vue'
import { db, fmtDuration, fmtTime, segmentStats } from '@/api/state'
import type { Segment, Task } from '@/api/types'
import { vendorApi, type InvalidMark, type QcNote, type QianchengChecks } from '@/api/vendor'
import { toTask } from '@/api/sync'
import { toast } from '@/composables/toast'
import ReferenceTexts from '@/components/ReferenceTexts.vue'
import { QIANCHENG_RULES, QIANCHENG_TERMS, qianchengChecks } from '@/utils/qiancheng'

const route = useRoute()
const router = useRouter()
const pid = computed(() => Number(route.params.pid))
const tid = computed(() => Number(route.params.tid))
const listPath = computed(() => `/vendor/project/${pid.value}/long-audio`)

const task = ref<Task | null>(null)
const editable = ref(true)
const reference = ref({ dialectText: '', standardText: '' })
/** 服务端返回的千城检查（含无效原因、质检原因清单）；非拾音任务为 null */
const checks = ref<QianchengChecks | null>(null)
const qcNote = ref<QcNote | null>(null)
const invalid = ref<InvalidMark | null>(null)
const audio = ref<HTMLAudioElement | null>(null)

const selectedId = ref<number | null>(null)
const filter = ref<'all' | 'pending' | 'draft' | 'done' | 'rejected'>('all')
const speakerFilter = ref('全部说话人')
const easyOnly = ref(false)
const zoom = ref(1)
const playhead = ref(0)
const playing = ref(false)
const speed = ref(1)
const savedAt = ref('')
const dirty = ref(false)
const autoSaving = ref(false)
const sideTab = ref<'list' | 'rules' | 'checks'>('list')
const showReset = ref(false)
const showSubmitFail = ref(false)
const showChecksFail = ref(false)
const showDict = ref(false)
const showRules = ref(false)
const showInvalid = ref(false)
const invalidForm = ref<InvalidMark>({ reason: '', note: '' })
const footOpen = ref(true)
const saving = ref(false)
let audioErrorNotified = false

/** 拾音导入的任务按千城交付：一条一段的单句布局 + 千城检查 */
const qcMode = computed(() => checks.value?.mode === 'qiancheng')
const fileSec = computed(() => checks.value?.fileSec || task.value?.duration || 0)

async function load() {
  stop()
  clearTimeout(autoTimer)
  task.value = null
  try {
    const data = await vendorApi.annotation(tid.value)
    reference.value = data.reference || { dialectText: '', standardText: '' }
    checks.value = data.checks || null
    qcNote.value = data.qcNote || null
    invalid.value = data.checks?.invalid ? { reason: data.checks.invalid.reason, note: data.checks.invalid.note || '' } : null
    editable.value = ['pending', 'annotating'].includes(data.task.statusKey || data.task.status)
    task.value = {
      ...toTask(data.task),
      segments: (data.segments || []).map((s: any) => ({
        id: s.id,
        idx: s.idx,
        start: s.start,
        end: s.end,
        speaker: s.speaker,
        status: s.status,
        text: s.text,
        qcNote: s.qcNote || '',
        easy: Boolean(s.easy)
      }))
    }
    const segs = task.value.segments
    selectedId.value = (segs.find((s) => s.status === 'rejected') || segs[0])?.id ?? null
    if (selectedId.value != null) playhead.value = segs.find((s) => s.id === selectedId.value)!.start
    savedAt.value = data.annotation?.updatedAt || ''
    dirty.value = false
    sideTab.value = qcMode.value ? 'checks' : 'list'
    zoom.value = 1
  } catch (e) {
    toast((e as Error).message || '标注数据加载失败', 'err')
  }
}

const speakers = computed(() => {
  const set = new Set((task.value?.segments || []).map((s) => s.speaker))
  const list = Array.from(set).sort()
  return list.length ? list : ['S1']
})
const selected = computed<Segment | undefined>(() => task.value?.segments.find((s) => s.id === selectedId.value))
const stats = computed(() => segmentStats(task.value?.segments || []))
const rejectedCount = computed(() => (task.value?.segments || []).filter((s) => s.status === 'rejected').length)
const list = computed(() => {
  let rows = task.value?.segments || []
  if (filter.value !== 'all') rows = rows.filter((s) => s.status === filter.value)
  if (speakerFilter.value !== '全部说话人') rows = rows.filter((s) => s.speaker === speakerFilter.value)
  if (easyOnly.value) rows = rows.filter((s) => s.easy)
  return rows
})
/** 千城检查实时版：边改边看，规则与后端一致 */
const live = computed(() =>
  qcMode.value && task.value ? qianchengChecks(task.value.segments, fileSec.value, reference.value.standardText) : null
)
const voiceSec = computed(() => (selected.value ? Math.max(0, selected.value.end - selected.value.start) : 0))
const headSil = computed(() => (selected.value ? selected.value.start : 0))
const tailSil = computed(() => (selected.value ? Math.max(0, fileSec.value - selected.value.end) : 0))
const silOk = (x: number) => x >= 0.095 && x <= 0.505

const STATUS_TEXT: Record<string, string> = { done: '已完成', draft: '草稿', pending: '待标注', rejected: '被拒', passed: '已通过' }

watch(speed, (value) => {
  if (audio.value) audio.value.playbackRate = value
})

// ---------------------------------------------------------------- 播放

let stopAt: number | null = null
let raf = 0

function seek(time: number) {
  if (!task.value) return
  const value = Math.max(0, Math.min(task.value.duration, Number(time) || 0))
  playhead.value = value
  const player = audio.value
  if (!player) return
  if (player.readyState >= 1) player.currentTime = value
  else player.addEventListener('loadedmetadata', () => { player.currentTime = value }, { once: true })
}

function tick() {
  const p = audio.value
  if (!p) return
  playhead.value = p.currentTime
  if (stopAt != null && p.currentTime >= stopAt) {
    p.pause()
    playhead.value = stopAt
    stopAt = null
    return
  }
  if (!p.paused) raf = requestAnimationFrame(tick)
}

function onPlay() {
  playing.value = true
  cancelAnimationFrame(raf)
  raf = requestAnimationFrame(tick)
}

async function startPlay() {
  const player = audio.value
  if (!player || !task.value) {
    toast('音频尚未加载完成，请稍后重试', 'err')
    return
  }
  player.playbackRate = speed.value
  try {
    await player.play()
  } catch {
    toast('浏览器未能播放音频，请再次点击播放或检查浏览器声音权限', 'err')
  }
}

async function togglePlay() {
  if (playing.value) {
    stop()
    return
  }
  stopAt = null
  if (audio.value?.ended || playhead.value >= (task.value?.duration || 0)) seek(0)
  await startPlay()
}

/** 只播当前段：从段首播到段尾自动停 */
async function playSegment() {
  if (playing.value) {
    stop()
    return
  }
  const s = selected.value
  if (!s) return togglePlay()
  seek(s.start)
  stopAt = s.end
  await startPlay()
}

async function playRange(from: number, to: number) {
  stop()
  seek(Math.max(0, from))
  stopAt = to
  await startPlay()
}

function stop() {
  audio.value?.pause()
  stopAt = null
  playing.value = false
  cancelAnimationFrame(raf)
}

function onAudioError() {
  playing.value = false
  if (!audioErrorNotified) {
    toast('音频加载失败，请刷新页面后重试', 'err')
    audioErrorNotified = true
  }
}

function playSpeaker(speaker: string) {
  const segment = task.value?.segments.find((s) => s.speaker === speaker)
  if (!segment) return
  select(segment.id)
  void playSegment()
}

function fullLength() {
  zoom.value = 1
  seek(0)
}

// ---------------------------------------------------------------- 编辑

function select(id: number, movePlayhead = true) {
  selectedId.value = id
  const s = task.value?.segments.find((x) => x.id === id)
  if (s && movePlayhead) seek(s.start)
}

function onCreate(p: { start: number; end: number; speaker: string }) {
  if (!task.value || !editable.value) return
  const maxIdx = Math.max(...task.value.segments.map((s) => s.idx), 0)
  const seg: Segment = {
    id: task.value.id * 1000 + maxIdx + 500,
    idx: maxIdx + 1,
    start: p.start,
    end: p.end,
    speaker: p.speaker,
    status: 'draft',
    text: '',
    easy: true
  }
  task.value.segments.push(seg)
  select(seg.id)
  markDirty()
  toast(qcMode.value ? '已新建段' : `已在 ${p.speaker} 轨道新建拉框`, 'ok')
}

function onResize(p: { id: number; start: number; end: number; done: boolean }) {
  const s = task.value?.segments.find((x) => x.id === p.id)
  if (!s || !editable.value) return
  s.start = p.start
  s.end = p.end
  if (p.done) markDirty()
}

/** 微调起点 / 终点，并试听调整处附近 0.8 秒 */
function nudge(edge: 'start' | 'end', delta: number) {
  const s = selected.value
  if (!s || !task.value || !editable.value) return
  const r2 = (x: number) => Math.round(x * 100) / 100
  if (edge === 'start') s.start = r2(Math.max(0, Math.min(s.end - 0.05, s.start + delta)))
  else s.end = r2(Math.min(task.value.duration, Math.max(s.start + 0.05, s.end + delta)))
  markDirty()
  if (edge === 'start') void playRange(s.start, s.start + 0.8)
  else void playRange(s.end - 0.8, s.end)
}

function onTextInput(s: Segment) {
  if (!s.text.trim() && s.status === 'done') s.status = 'draft'
  markDirty()
}

function setStatus(status: Segment['status']) {
  const s = selected.value
  if (!s) return
  if (status === 'done' && !s.text.trim()) {
    toast('请先填写转写文本', 'err')
    return
  }
  s.status = status
  markDirty()
}

function addSpeaker() {
  if (!selected.value) return
  let index = speakers.value.length + 1
  while (speakers.value.includes(`S${index}`)) index += 1
  selected.value.speaker = `S${index}`
  markDirty()
}

function removeSeg() {
  if (!selected.value || !task.value) return
  const id = selected.value.id
  task.value.segments = task.value.segments.filter((s) => s.id !== id)
  selectedId.value = task.value.segments[0]?.id ?? null
  markDirty()
  toast('已删除', 'info')
}

function nextOf(status: Segment['status']) {
  if (!task.value) return
  const rows = task.value.segments
  const start = rows.findIndex((s) => s.id === selectedId.value)
  const ordered = [...rows.slice(start + 1), ...rows.slice(0, start + 1)]
  const hit = ordered.find((s) => s.status === status)
  if (hit) select(hit.id)
  else toast(`没有${STATUS_TEXT[status]}的转写框了`, 'info')
}

function nextSegment(direction: number) {
  if (!task.value?.segments.length) return
  const index = task.value.segments.findIndex((s) => s.id === selectedId.value)
  const next = (index + direction + task.value.segments.length) % task.value.segments.length
  select(task.value.segments[next].id)
}

function doReset() {
  if (!task.value) return
  task.value.segments.forEach((s) => {
    s.text = ''
    s.status = 'pending'
  })
  showReset.value = false
  selectedId.value = task.value.segments[0]?.id ?? null
  markDirty()
  toast('已重置，转写框恢复为待标注', 'info')
}

// ---------------------------------------------------------------- 保存（停手 2 秒自动保存）

let autoTimer: number | undefined
let editSeq = 0
let inflight: Promise<boolean> | null = null

function markDirty() {
  if (!editable.value) return
  dirty.value = true
  editSeq += 1
  clearTimeout(autoTimer)
  autoTimer = window.setTimeout(() => void save(true), 2000)
}

async function save(silent = false, extra: { invalid?: InvalidMark | null } = {}): Promise<boolean> {
  if (!task.value || !editable.value) return true
  clearTimeout(autoTimer)
  if (inflight) await inflight
  if (silent && !dirty.value && !('invalid' in extra)) return true
  const seq = editSeq
  const id = tid.value
  if (silent) autoSaving.value = true
  else saving.value = true
  inflight = (async () => {
    try {
      const resp = await vendorApi.saveAnnotation(id, task.value!.segments, extra)
      if (id !== tid.value) return true
      savedAt.value = resp.savedAt || new Date().toLocaleString('zh-CN', { hour12: false })
      if (resp.checks) checks.value = resp.checks
      if (editSeq === seq) dirty.value = false
      if (!silent) toast('已保存', 'ok')
      return true
    } catch (e) {
      toast((silent ? '自动保存失败：' : '') + ((e as Error).message || '保存失败'), 'err')
      return false
    } finally {
      autoSaving.value = false
      saving.value = false
    }
  })()
  const ok = await inflight
  inflight = null
  return ok
}

async function guardLeave() {
  if (!dirty.value || !editable.value) return true
  if (await save(true)) return true
  return window.confirm('修改还没保存成功，确定离开吗？离开后这些修改会丢失。')
}
onBeforeRouteLeave(guardLeave)
onBeforeRouteUpdate(guardLeave)

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (dirty.value && editable.value) {
    e.preventDefault()
    e.returnValue = ''
  }
}

const saveText = computed(() => {
  if (!editable.value) return '只读'
  if (autoSaving.value || saving.value) return '保存中…'
  if (dirty.value) return '有修改，稍后自动保存'
  return savedAt.value ? `已保存 ${String(savedAt.value).slice(-8)}` : '未修改'
})

// ---------------------------------------------------------------- 标记无效

function openInvalid() {
  invalidForm.value = { reason: invalid.value?.reason || '', note: invalid.value?.note || '' }
  showInvalid.value = true
}

async function confirmInvalid() {
  if (!invalidForm.value.reason) {
    toast('请选择无效原因', 'err')
    return
  }
  const prev = invalid.value
  invalid.value = { reason: invalidForm.value.reason, note: (invalidForm.value.note || '').trim() }
  showInvalid.value = false
  if (!(await save(true, { invalid: invalid.value }))) invalid.value = prev
  else toast('已标记无效，提交后不进交付包', 'ok')
}

async function clearInvalid() {
  const prev = invalid.value
  invalid.value = null
  if (!(await save(true, { invalid: null }))) invalid.value = prev
  else toast('已取消无效标记', 'info')
}

// ---------------------------------------------------------------- 提交

async function submit(goNext = true) {
  if (!task.value || !editable.value || saving.value) return
  if (qcMode.value) {
    if (!invalid.value && live.value?.errors.length) {
      showChecksFail.value = true
      return
    }
    task.value.segments.forEach((s) => {
      if (s.text.trim()) s.status = 'done'
    })
  } else {
    const done = task.value.segments.filter((s) => s.status === 'done' && s.text.trim())
    if (done.length !== task.value.segments.length) {
      showSubmitFail.value = true
      return
    }
  }
  clearTimeout(autoTimer)
  if (inflight) await inflight
  saving.value = true
  try {
    await vendorApi.submitAnnotation(tid.value, task.value.segments, qcMode.value ? { invalid: invalid.value } : {})
  } catch (e) {
    toast((e as Error).message || '提交失败', 'err')
    saving.value = false
    return
  }
  saving.value = false
  dirty.value = false
  task.value.status = '待质检'
  db.tasks.forEach((t) => {
    if (t.id === task.value?.id) Object.assign(t, task.value)
  })
  toast('已提交，进入质检队列', 'ok')
  if (goNext) await openNext()
  else router.push(listPath.value)
}

/** 下一条：先接着做我手上的（退回的优先），没有就从任务池领最早的一条 */
async function openNext() {
  try {
    const mine = (await vendorApi.projectTasks(pid.value, 'mine')).tasks
      .filter((t: any) => (t.statusKey || t.status) === 'annotating' && t.id !== tid.value)
      .sort((a: any, b: any) => (b.reworkCount || 0) - (a.reworkCount || 0) || a.id - b.id)
    let next: number | null = mine[0]?.id ?? null
    if (!next) {
      const pool = (await vendorApi.projectTasks(pid.value, 'pool')).tasks
      for (const t of pool.slice(0, 3)) {
        try {
          await vendorApi.claim(t.id)
          next = t.id
          break
        } catch {
          /* 被别人抢先领了，试下一条 */
        }
      }
    }
    if (next) router.push(`${listPath.value}/annotate/${next}`)
    else {
      toast('没有更多可做的任务了', 'info')
      router.push(listPath.value)
    }
  } catch {
    router.push(listPath.value)
  }
}

// ---------------------------------------------------------------- 快捷键

const anyModal = computed(
  () => showReset.value || showSubmitFail.value || showChecksFail.value || showDict.value || showRules.value || showInvalid.value
)

function onKey(e: KeyboardEvent) {
  if (!task.value || anyModal.value) return
  const mod = e.ctrlKey || e.metaKey
  if (e.key === 'Tab' && !mod && !e.altKey && !e.shiftKey) {
    e.preventDefault()
    void playSegment()
  } else if (mod && e.key === 'Enter') {
    e.preventDefault()
    void submit(true)
  } else if (mod && (e.key === 's' || e.key === 'S')) {
    e.preventDefault()
    void save(false)
  } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault()
    nudge(e.shiftKey ? 'end' : 'start', e.key === 'ArrowLeft' ? -0.05 : 0.05)
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault()
    nextSegment(e.key === 'ArrowUp' ? -1 : 1)
  }
}

const SHORTCUTS: [string, string][] = [
  ['Tab', '播放 / 暂停当前段'],
  ['Alt + ← / →', '起点前移 / 后移 0.05 秒并试听'],
  ['Alt + Shift + ← / →', '终点前移 / 后移 0.05 秒并试听'],
  ['Alt + ↑ / ↓', '上一段 / 下一段'],
  ['Ctrl + S', '保存（停手 2 秒也会自动保存）'],
  ['Ctrl + Enter', '提交并打开下一条']
]

onMounted(() => {
  void load()
  window.addEventListener('keydown', onKey)
  window.addEventListener('beforeunload', onBeforeUnload)
})
watch(tid, (v, old) => {
  if (v && v !== old) void load()
})
onBeforeUnmount(() => {
  stop()
  clearTimeout(autoTimer)
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('beforeunload', onBeforeUnload)
})
</script>

<template>
  <div v-if="task" class="editor">
    <audio
      v-if="task.mediaUrl"
      ref="audio"
      :src="task.mediaUrl"
      preload="auto"
      @timeupdate="playhead = audio?.currentTime || 0"
      @play="onPlay"
      @pause="playing = false"
      @ended="playing = false"
      @error="onAudioError"
    ></audio>

    <div class="ed-head">
      <button class="btn ghost sm" @click="router.push(listPath)">← 返回</button>
      <span class="task-no">任务 #{{ task.id }}</span>
      <span class="mono muted">（{{ fmtDuration(task.duration) }}）</span>
      <span v-if="qcMode" class="tag orange">千城 · 单句</span>
      <span v-else class="tag blue">人工标注</span>
      <span v-if="qcNote || rejectedCount" class="tag red">已退回</span>
      <span v-if="invalid" class="tag gray">已标记无效</span>
      <span v-if="!editable" class="tag gray">{{ task.status }} · 只读</span>
      <div class="spacer"></div>
      <span class="save-state" :class="{ dirty: dirty || autoSaving }"><i></i>{{ saveText }}</span>
      <template v-if="!qcMode">
        <button class="btn sm" :disabled="!editable" @click="showReset = true">重置重做</button>
        <button class="btn sm" @click="showDict = true">方言辞典</button>
      </template>
      <button class="btn sm" @click="showRules = true">作业规则</button>
      <button class="btn sm" :disabled="saving || !editable" title="Ctrl + S" @click="save(false)">保存</button>
      <button v-if="qcMode" class="btn sm" :disabled="!editable" @click="openInvalid">{{ invalid ? '修改无效原因' : '标记无效' }}</button>
      <button class="btn sm primary" :disabled="saving || !editable" title="Ctrl + Enter" @click="submit(true)">提交并下一条</button>
    </div>

    <div v-if="qcNote" class="banner reject">
      <b>质检退回</b>
      <span v-if="qcNote.reasons.length" class="reasons">{{ qcNote.reasons.join('、') }}</span>
      <span class="note">{{ qcNote.comment || '请按质检意见修改后重新提交' }}</span>
      <span class="muted by">{{ qcNote.reviewer }} {{ qcNote.at }}</span>
    </div>
    <div v-if="invalid" class="banner invalid">
      <b>已标记无效</b>
      <span>{{ invalid.reason }}<template v-if="invalid.note">：{{ invalid.note }}</template></span>
      <span class="muted">提交后进入质检，不进千城交付包</span>
      <button v-if="editable" class="btn sm ghost" @click="clearInvalid">取消无效</button>
    </div>

    <div class="ed-body">
      <div class="ed-main">
        <div v-if="!qcMode" class="wave-overview">
          <Waveform
            :duration="task.duration"
            :segments="task.segments"
            :speakers="speakers"
            :audio-url="task.mediaUrl"
            variant="overview"
            :selected-id="selectedId"
            :playhead="playhead"
            :editable="false"
            @select="select"
            @seek="seek"
          />
        </div>
        <Waveform
          :duration="task.duration"
          :segments="task.segments"
          :speakers="speakers"
          :audio-url="task.mediaUrl"
          :selected-id="selectedId"
          :zoom="zoom"
          :playhead="playhead"
          :editable="editable"
          @select="select"
          @seek="seek"
          @create="onCreate"
          @resize="onResize"
        />
        <div class="wave-hint">
          拖动选中段两侧的红色把手调整起止；Alt + ←/→ 微调起点、Alt + Shift + ←/→ 微调终点；Tab 只播本段<template v-if="!qcMode">；在波形空白处拖拽可新建拉框</template>
        </div>

        <div class="transport">
          <span class="mono time">{{ fmtTime(playhead) }} / {{ fmtTime(task.duration) }}</span>
          <div class="transport-center">
            <button class="icon-btn" title="后退 5 秒" @click="seek(playhead - 5)">↺</button>
            <button v-if="!qcMode" class="icon-btn" title="上一框（Alt + ↑）" @click="nextSegment(-1)">|◀</button>
            <button class="play" :title="playing ? '暂停' : '从播放头播放'" @click="togglePlay">{{ playing ? '❙❙' : '▶' }}</button>
            <button class="btn sm seg-play" title="Tab" :disabled="!selected" @click="playSegment">▶ 只播本段</button>
            <button v-if="!qcMode" class="icon-btn" title="下一框（Alt + ↓）" @click="nextSegment(1)">▶|</button>
            <select v-model.number="speed" class="select sm speed" title="播放速度">
              <option :value="0.5">0.5x</option>
              <option :value="0.75">0.75x</option>
              <option :value="1">1x</option>
              <option :value="1.25">1.25x</option>
              <option :value="1.5">1.5x</option>
              <option :value="2">2x</option>
            </select>
          </div>
          <div class="zoom-controls">
            <button class="icon-btn" title="缩小" @click="zoom = Math.max(1, zoom - 0.5)">−</button>
            <input v-model.number="zoom" type="range" min="1" max="6" step="0.5" class="range" />
            <button class="icon-btn" title="放大" @click="zoom = Math.min(6, zoom + 0.5)">＋</button>
            <span class="mono muted">{{ Math.round(zoom * 100) }}%</span>
            <button class="btn sm" @click="fullLength">全长</button>
          </div>
        </div>

        <div v-if="!qcMode" class="speaker-bar">
          <span class="speaker-title">说话人样本</span>
          <button v-for="sp in speakers" :key="sp" class="speaker-chip" @click="playSpeaker(sp)">
            <i></i>{{ sp }} <span>{{ task.segments.filter((s) => s.speaker === sp).length }}</span><b>▶</b>
          </button>
          <button class="speaker-add" :disabled="!editable" @click="addSpeaker">＋ 新建说话人</button>
        </div>

        <ReferenceTexts class="ref-block" :dialect="reference.dialectText" :standard="reference.standardText" />

        <!-- 千城：单句编辑 -->
        <div v-if="qcMode" class="qc-edit">
          <template v-if="selected">
            <div class="qc-metrics">
              <label>起点 <input v-model.number="selected.start" type="number" step="0.01" min="0" class="input sm" :disabled="!editable" @change="markDirty" /> s</label>
              <label>终点 <input v-model.number="selected.end" type="number" step="0.01" min="0" class="input sm" :disabled="!editable" @change="markDirty" /> s</label>
              <span class="metric" :class="{ bad: voiceSec < 2 || voiceSec > 60 }">有效时长 <b>{{ voiceSec.toFixed(2) }}s</b></span>
              <span class="metric" :class="{ warn: !silOk(headSil) }">开头静音 <b>{{ Math.round(headSil * 1000) }}ms</b></span>
              <span class="metric" :class="{ warn: !silOk(tailSil) }">结尾静音 <b>{{ Math.round(tailSil * 1000) }}ms</b></span>
              <button v-if="task.segments.length > 1 && editable" class="btn sm ghost danger" @click="removeSeg">删除这段</button>
            </div>
            <div v-if="selected.status === 'rejected' && selected.qcNote" class="seg-reject">质检意见：{{ selected.qcNote }}</div>
            <textarea
              v-model="selected.text"
              class="textarea qc-text"
              rows="3"
              placeholder="按实际听到的方言内容转写，句尾加全角标点"
              :disabled="!editable"
              @input="onTextInput(selected)"
            ></textarea>
          </template>
          <div v-else class="muted">没有标注段：在波形上拖拽框出人声范围</div>
        </div>

        <!-- 通用：拉框编辑 -->
        <div v-else class="seg-edit" :class="{ none: !selected }">
          <template v-if="selected">
            <div class="segment-meta">
              <span class="segment-no">#{{ selected.idx }}</span>
              <select v-model="selected.speaker" class="select sm" :disabled="!editable" @change="markDirty">
                <option v-for="sp in speakers" :key="sp">{{ sp }}</option>
              </select>
              <label>起 <input v-model.number="selected.start" type="number" step="0.01" class="input sm" :disabled="!editable" @change="markDirty" /></label>
              <label>止 <input v-model.number="selected.end" type="number" step="0.01" class="input sm" :disabled="!editable" @change="markDirty" /></label>
            </div>
            <div class="seg-text-col">
              <div v-if="selected.status === 'rejected' && selected.qcNote" class="seg-reject">质检意见：{{ selected.qcNote }}</div>
              <textarea v-model="selected.text" class="textarea" rows="2" placeholder="请输入该拉框的转写文本" :disabled="!editable" @input="onTextInput(selected)"></textarea>
            </div>
            <div class="segment-actions">
              <button class="btn sm" :disabled="!editable" @click="setStatus('draft')">存为草稿</button>
              <button class="btn sm primary" :disabled="!editable" @click="setStatus('done')">标记完成</button>
              <button class="btn sm ghost danger" :disabled="!editable" @click="removeSeg">删除</button>
            </div>
          </template>
          <div v-else class="muted">点击波形上的拉框开始编辑，或在轨道空白处拖拽新建拉框</div>
        </div>

        <div v-if="!qcMode" class="ed-foot" :class="{ collapsed: !footOpen }">
          <div class="foot-head">
            <b>全部转写框（共 {{ task.segments.length }} 框）</b>
            <div class="spacer"></div>
            <span class="muted">已标注 {{ stats.done }} / 草稿 {{ stats.draft }} / 待标注 {{ stats.pending }}<template v-if="rejectedCount"> / 被拒 {{ rejectedCount }}</template></span>
            <button class="btn sm ghost" @click="footOpen = !footOpen">{{ footOpen ? '收起 ▾' : '展开 ▴' }}</button>
          </div>
          <div v-show="footOpen" class="transcript-list">
            <div
              v-for="s in task.segments"
              :key="s.id"
              class="transcript-row"
              :class="{ selected: s.id === selectedId, rejected: s.status === 'rejected' }"
              @click="select(s.id)"
            >
              <div class="transcript-meta">
                <span class="mono">#{{ s.idx }} {{ fmtTime(s.start) }}–{{ fmtTime(s.end) }}</span>
                <span>{{ s.speaker }}</span>
                <span class="status-text" :class="s.status">{{ STATUS_TEXT[s.status] || s.status }}</span>
                <span v-if="s.status === 'rejected' && s.qcNote" class="reject-note">{{ s.qcNote }}</span>
              </div>
              <textarea
                v-model="s.text"
                rows="2"
                placeholder="（空）点击输入转写文本"
                :disabled="!editable"
                @focus="select(s.id, false)"
                @click.stop
                @input="onTextInput(s)"
              ></textarea>
            </div>
          </div>
        </div>
      </div>

      <aside class="ed-side">
        <div class="side-tabs">
          <div v-if="qcMode" :class="{ on: sideTab === 'checks' }" @click="sideTab = 'checks'">
            千城检查<span v-if="live?.errors.length" class="badge">{{ live.errors.length }}</span>
          </div>
          <div v-else :class="{ on: sideTab === 'list' }" @click="sideTab = 'list'">拉框列表</div>
          <div :class="{ on: sideTab === 'rules' }" @click="sideTab = 'rules'">规则与快捷键</div>
        </div>

        <div v-if="sideTab === 'checks' && live" class="checks-pane">
          <div v-if="invalid" class="check-line muted">已标记无效（{{ invalid.reason }}），下面的错误不拦提交。</div>
          <div v-if="!live.errors.length && !live.warnings.length" class="check-ok">✓ 全部符合千城交付要求</div>
          <div v-for="e in live.errors" :key="'e' + e" class="check-line err">✕ {{ e }}</div>
          <div v-for="w in live.warnings" :key="'w' + w" class="check-line warn">! {{ w }}</div>
          <p class="check-tip">红色错误要改完才能提交（或标记无效）；黄色提示尽量调整。规则与导出千城交付包时一致。</p>
        </div>

        <template v-else-if="sideTab === 'list'">
          <div class="side-title">拉框列表（{{ task.segments.length }}）</div>
          <div class="side-stats">
            <span class="done">已标注 {{ stats.done }}</span>
            <span class="draft">草稿 {{ stats.draft }}</span>
            <span class="pending">待标注 {{ stats.pending }}</span>
            <span v-if="rejectedCount" class="rejected">被拒 {{ rejectedCount }}</span>
          </div>
          <div class="side-filter">
            <div class="next-actions">
              <button class="btn sm" @click="nextOf(rejectedCount ? 'rejected' : 'pending')">→ 下一个{{ rejectedCount ? '被拒' : '待标注' }}</button>
              <button class="btn sm" @click="nextOf('draft')">→ 下一个草稿</button>
            </div>
            <div class="chips">
              <span :class="{ on: filter === 'all' }" @click="filter = 'all'">全部</span>
              <span :class="{ on: filter === 'pending' }" @click="filter = 'pending'">待标注</span>
              <span :class="{ on: filter === 'draft' }" @click="filter = 'draft'">草稿</span>
              <span :class="{ on: filter === 'done' }" @click="filter = 'done'">已完成</span>
              <span v-if="rejectedCount" :class="{ on: filter === 'rejected' }" @click="filter = 'rejected'">被拒</span>
              <select v-model="speakerFilter" class="select sm">
                <option>全部说话人</option>
                <option v-for="sp in speakers" :key="sp">{{ sp }}</option>
              </select>
            </div>
            <label class="easy-filter"><input v-model="easyOnly" type="checkbox" /> 仅看 easy</label>
          </div>
          <div class="side-list">
            <div v-for="s in list" :key="s.id" class="side-item-row" :class="{ active: s.id === selectedId }" @click="select(s.id)">
              <div class="row-top">
                <span class="mono">#{{ s.idx }} {{ fmtTime(s.start) }}–{{ fmtTime(s.end) }}</span>
                <span class="status-text" :class="s.status">{{ STATUS_TEXT[s.status] || s.status }}</span>
              </div>
              <div class="row-speaker"><i></i>{{ s.speaker }}</div>
              <div class="row-text" :class="{ empty: !s.text }">{{ s.text || '（空）' }}</div>
              <div v-if="s.status === 'rejected' && s.qcNote" class="reject-note">质检：{{ s.qcNote }}</div>
            </div>
            <div v-if="!list.length" class="empty">当前筛选下没有拉框</div>
          </div>
        </template>

        <div v-else class="rules-pane">
          <template v-if="qcMode">
            <h4>千城转写规范</h4>
            <ol><li v-for="r in QIANCHENG_RULES" :key="r">{{ r }}</li></ol>
          </template>
          <template v-else>
            <h4>长音频拉框标注规则</h4>
            <ol>
              <li>按说话人分轨，同一时间只允许一个主说话人轨道。</li>
              <li>拉框边界需贴合人声，前后留白不超过 0.3 秒。</li>
              <li>转写文本需完整保留语气词、口语重复与停顿标记。</li>
              <li>超过 2 秒的静音段需拉框并标注为「静音」。</li>
              <li>多人重叠说话时，在重叠区间为上一位说话人补结束边界。</li>
              <li>不确定的方言词汇先按听到的发音转写，再在方言辞典中登记。</li>
            </ol>
          </template>
          <h4 class="mt">快捷键</h4>
          <table class="keys"><tr v-for="k in SHORTCUTS" :key="k[0]"><td><kbd>{{ k[0] }}</kbd></td><td>{{ k[1] }}</td></tr></table>
        </div>
      </aside>
    </div>

    <Modal v-if="showReset" title="重置重做" @close="showReset = false">
      将清空当前任务的全部转写文本，并把 {{ task.segments.length }} 个拉框恢复为「待标注」。
      <template #foot><button class="btn" @click="showReset = false">取消</button><button class="btn primary" @click="doReset">确认重置</button></template>
    </Modal>
    <Modal v-if="showSubmitFail" title="暂时无法提交" @close="showSubmitFail = false">
      <p style="margin: 0 0 10px">还有 {{ task.segments.length - stats.done }} 个转写框未完成：</p>
      <p class="muted" style="margin: 0">
        待标注 {{ stats.pending }} 框 · 草稿 {{ stats.draft }} 框<template v-if="rejectedCount"> · 被拒 {{ rejectedCount }} 框（改好后点「标记完成」）</template>。请全部标记完成后重新提交。
      </p>
      <template #foot><button class="btn primary" @click="showSubmitFail = false">去处理</button></template>
    </Modal>
    <Modal v-if="showChecksFail" title="千城检查未通过" @close="showChecksFail = false">
      <p style="margin: 0 0 8px">下面的问题改好后才能提交；整条确实不能用的，点「标记无效」。</p>
      <ul class="fail-list"><li v-for="e in live?.errors || []" :key="e">{{ e }}</li></ul>
      <template #foot>
        <button class="btn" @click="showChecksFail = false; openInvalid()">标记无效</button>
        <button class="btn primary" @click="showChecksFail = false">去修改</button>
      </template>
    </Modal>
    <Modal v-if="showInvalid" title="标记无效" @close="showInvalid = false">
      <p class="muted" style="margin: 0 0 10px">整条录音不能交付时使用。标记后仍要提交，质检确认后不进千城交付包。</p>
      <div class="reason-chips">
        <span
          v-for="r in checks?.invalidReasons || []"
          :key="r"
          :class="{ on: invalidForm.reason === r }"
          @click="invalidForm.reason = r"
        >{{ r }}</span>
      </div>
      <textarea v-model="invalidForm.note" class="textarea" rows="2" placeholder="补充说明（选填），如：3 秒处有车鸣，后半句听不清"></textarea>
      <template #foot>
        <button class="btn" @click="showInvalid = false">取消</button>
        <button class="btn primary" @click="confirmInvalid">确认无效</button>
      </template>
    </Modal>
    <Modal v-if="showDict" title="方言辞典" @close="showDict = false">
      <table class="table"><thead><tr><th>方言词</th><th>标准写法</th><th>备注</th></tr></thead><tbody>
        <tr><td>晓得咯</td><td>知道了</td><td>西南官话常见语气</td></tr><tr><td>莫得</td><td>没有</td><td>川渝片区</td></tr><tr><td>搞么子</td><td>做什么</td><td>湘语影响区</td></tr>
      </tbody></table>
      <template #foot><button class="btn" @click="showDict = false">关闭</button></template>
    </Modal>
    <Modal v-if="showRules" :title="qcMode ? '千城转写规范' : '作业规则'" wide @close="showRules = false">
      <template v-if="qcMode">
        <ol class="rule-list"><li v-for="r in QIANCHENG_RULES" :key="r">{{ r }}</li></ol>
        <table class="table" style="margin-top: 12px"><thead><tr><th>名词</th><th>含义</th><th>要求</th></tr></thead><tbody>
          <tr v-for="t in QIANCHENG_TERMS" :key="t[0]"><td>{{ t[0] }}</td><td>{{ t[1] }}</td><td>{{ t[2] }}</td></tr>
        </tbody></table>
      </template>
      <ol v-else class="rule-list"><li>每框必须填写完整转写文本后才能提交。</li><li>说话人切换需新建拉框，不可跨轨合并。</li><li>提交后进入质检，被拒的框会标红并附质检意见，改好后重新提交。</li><li>单任务返修超过 3 次将触发质量复核。</li></ol>
      <template #foot><button class="btn" @click="showRules = false">知道了</button></template>
    </Modal>
  </div>
</template>

<style scoped>
.editor { display: flex; flex-direction: column; height: 100vh; min-height: 600px; background: #fff; color: #1d2939; }
.editor > audio { display: none; }
.ed-head { min-height: 52px; flex: 0 0 52px; display: flex; align-items: center; gap: 10px; padding: 0 18px; border-bottom: 1px solid var(--line); background: #fff; }
.task-no { font-weight: 600; font-size: 15px; }
.save-state { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-3); margin-right: 4px; white-space: nowrap; }
.save-state i { width: 6px; height: 6px; border-radius: 50%; background: var(--success); }
.save-state.dirty i { background: var(--warning); }
.banner { display: flex; align-items: center; gap: 12px; padding: 8px 18px; font-size: 13px; border-bottom: 1px solid; flex-wrap: wrap; }
.banner.reject { background: #fff1f0; border-color: #ffccc7; color: #a8071a; }
.banner.invalid { background: #f5f5f5; border-color: #e5e7eb; color: #374151; }
.banner .reasons { padding: 0 6px; border-radius: 4px; background: #ffccc7; }
.banner .by { margin-left: auto; font-size: 12px; }
.ed-body { flex: 1; display: flex; min-height: 0; }
.ed-main { flex: 1; min-width: 0; overflow-y: auto; display: flex; flex-direction: column; }
.wave-overview { flex: 0 0 auto; padding: 8px 12px 0; background: #fafbfc; border-bottom: 1px solid #edf0f3; }
.wave-hint { padding: 8px 16px; color: #98a2b3; font-size: 12px; }
.transport { min-height: 58px; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px; padding: 0 18px; }
.transport-center { display: flex; align-items: center; gap: 10px; }
.time { font-size: 12px; color: #475467; }
.play { width: 42px; height: 42px; border-radius: 50%; border: 0; background: #1677ff; color: #fff; cursor: pointer; font-size: 16px; box-shadow: 0 3px 8px rgba(22,119,255,.22); }
.seg-play { white-space: nowrap; }
.icon-btn { width: 30px; height: 30px; border: 0; border-radius: 50%; background: transparent; color: #475467; cursor: pointer; font-size: 14px; }
.icon-btn:hover { background: #f2f4f7; }
.speed { width: 62px; margin-left: 4px; }
.zoom-controls { justify-self: end; display: flex; align-items: center; gap: 6px; font-size: 12px; }
.range { width: 92px; accent-color: #1677ff; }
.speaker-bar { display: flex; align-items: center; gap: 10px; min-height: 46px; padding: 0 18px; border-top: 1px solid #f2f4f7; border-bottom: 1px solid #f2f4f7; overflow-x: auto; }
.speaker-title { color: #667085; font-size: 12px; margin-right: 4px; white-space: nowrap; }
.speaker-chip { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 9px; border: 1px solid #e4e7ec; border-radius: 16px; background: #fff; color: #344054; cursor: pointer; white-space: nowrap; }
.speaker-chip i, .row-speaker i { width: 7px; height: 7px; border-radius: 50%; background: #3b82f6; }
.speaker-chip span { color: #667085; }
.speaker-chip b { color: #1677ff; font-size: 10px; }
.speaker-add { border: 0; background: transparent; color: #667085; cursor: pointer; white-space: nowrap; }
.seg-edit { display: grid; grid-template-columns: minmax(280px, .8fr) minmax(300px, 1.5fr) auto; align-items: center; gap: 12px; padding: 12px 18px; background: #fafbfc; border-bottom: 1px solid #e4e7ec; }
.seg-edit.none { display: block; color: #98a2b3; font-size: 12px; }
.seg-text-col { display: flex; flex-direction: column; gap: 4px; }
.segment-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.segment-meta label { display: flex; align-items: center; gap: 4px; color: #667085; font-size: 12px; }
.segment-meta input { width: 68px; }
.segment-no { color: #e1251b; font-weight: 600; }
.textarea { width: 100%; resize: vertical; min-height: 48px; }
.ref-block { margin: 8px 18px; }
.segment-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.danger { color: var(--danger); }
.seg-reject { color: #cf1322; font-size: 12px; }
.qc-edit { display: flex; flex-direction: column; gap: 10px; padding: 12px 18px 20px; }
.qc-metrics { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; font-size: 13px; color: #475467; }
.qc-metrics label { display: flex; align-items: center; gap: 6px; }
.qc-metrics input { width: 84px; }
.metric b { color: #1d2939; font-weight: 600; margin-left: 2px; }
.metric.bad b { color: #cf1322; }
.metric.warn b { color: #d46b08; }
.qc-text { font-size: 18px; line-height: 1.7; min-height: 92px; padding: 10px 12px; }
.ed-foot { flex: 1; min-height: 160px; background: #fff; }
.foot-head { display: flex; align-items: center; gap: 10px; padding: 12px 18px 8px; font-size: 13px; }
.transcript-list { padding: 0 14px 18px; }
.transcript-row { border: 1px solid transparent; border-radius: 5px; padding: 9px 10px; cursor: pointer; }
.transcript-row:hover { background: #fafbfc; }
.transcript-row.selected { border-color: #91caff; background: #f0f7ff; }
.transcript-row.rejected { border-left: 3px solid #ff4d4f; }
.transcript-meta { display: flex; align-items: center; gap: 12px; margin-bottom: 5px; color: #667085; font-size: 11px; }
.transcript-row textarea { width: 100%; border: 0; outline: 0; resize: vertical; background: transparent; color: #1677ff; font: 13px/1.8 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
.reject-note { color: #cf1322; font-size: 12px; }
.status-text.done { color: #00a870; }
.status-text.draft { color: #1677ff; }
.status-text.pending { color: #d46b08; }
.status-text.rejected { color: #cf1322; font-weight: 600; }
.ed-side { width: 370px; flex: 0 0 370px; border-left: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
.side-tabs { display: flex; flex: 0 0 42px; border-bottom: 1px solid var(--line); }
.side-tabs > div { flex: 1; display: flex; align-items: center; justify-content: center; gap: 6px; font-size: 13px; cursor: pointer; color: #667085; border-bottom: 2px solid transparent; }
.side-tabs > div.on { color: #1677ff; border-bottom-color: #1677ff; }
.badge { min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: #ff4d4f; color: #fff; font-size: 11px; line-height: 18px; text-align: center; }
.side-title { padding: 14px 16px 8px; font-size: 14px; font-weight: 600; }
.side-stats { display: flex; gap: 18px; padding: 4px 16px 12px; font-size: 12px; }
.side-stats span::before { content: ''; display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 5px; background: currentColor; }
.side-stats .rejected { color: #cf1322; }
.side-filter { padding: 0 14px 10px; border-bottom: 1px solid #f2f4f7; }
.next-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 12px; }
.next-actions .btn { text-align: left; }
.chips { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.chips > span { padding: 4px 9px; border-radius: 4px; font-size: 12px; color: #667085; cursor: pointer; }
.chips > span.on { background: #e6f4ff; color: #1677ff; }
.chips .select { margin-left: auto; }
.easy-filter { display: block; margin-top: 10px; color: #667085; font-size: 12px; }
.side-list { flex: 1; overflow: auto; padding: 6px 10px 16px; }
.side-item-row { padding: 11px 9px; border-bottom: 1px solid #f2f4f7; cursor: pointer; border-left: 3px solid transparent; }
.side-item-row:hover { background: #fafbfc; }
.side-item-row.active { background: #f0f7ff; border-left-color: #1677ff; }
.row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; color: #667085; }
.row-speaker { display: flex; align-items: center; gap: 5px; margin-top: 7px; font-size: 12px; color: #475467; }
.row-text { margin-top: 5px; color: #344054; font-size: 13px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; }
.row-text.empty { color: #98a2b3; }
.checks-pane { padding: 14px 16px; overflow: auto; display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
.check-ok { padding: 10px 12px; border-radius: 6px; background: #f0fdf4; color: #15803d; }
.check-line { padding: 7px 10px; border-radius: 6px; line-height: 1.6; }
.check-line.err { background: #fff1f0; color: #cf1322; }
.check-line.warn { background: #fffbe6; color: #ad6800; }
.check-tip { margin: 8px 0 0; color: #98a2b3; font-size: 12px; line-height: 1.7; }
.rules-pane { padding: 16px; overflow: auto; font-size: 12px; line-height: 1.8; }
.rules-pane h4 { margin: 0 0 8px; font-size: 13px; }
.rules-pane h4.mt { margin-top: 16px; }
.rules-pane ol { padding-left: 16px; margin: 0; color: #667085; }
.keys td { padding: 3px 10px 3px 0; color: #667085; vertical-align: top; }
kbd { display: inline-block; padding: 0 6px; border: 1px solid #d0d5dd; border-bottom-width: 2px; border-radius: 4px; background: #f9fafb; font: 11px/18px ui-monospace, monospace; color: #344054; white-space: nowrap; }
.rule-list { line-height: 1.9; padding-left: 18px; margin: 0; }
.fail-list { margin: 0; padding-left: 18px; color: #cf1322; line-height: 1.9; }
.reason-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.reason-chips span { padding: 5px 12px; border: 1px solid #d0d5dd; border-radius: 16px; cursor: pointer; font-size: 13px; }
.reason-chips span.on { border-color: #1677ff; background: #e6f4ff; color: #1677ff; }
.empty { padding: 30px 10px; text-align: center; color: #98a2b3; }
@media (max-width: 1100px) {
  .ed-side { width: 320px; flex-basis: 320px; }
  .seg-edit { grid-template-columns: 1fr; }
  .zoom-controls .range, .zoom-controls .muted { display: none; }
}
</style>
