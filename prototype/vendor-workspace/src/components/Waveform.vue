<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Segment } from '@/api/types'
import { fmtTime } from '@/api/state'

const props = withDefaults(
  defineProps<{
    duration: number
    segments: Segment[]
    speakers: string[]
    audioUrl?: string
    variant?: 'overview' | 'detail'
    mode?: 'annotate' | 'qc'
    selectedId?: number | null
    zoom?: number
    playhead?: number
    editable?: boolean
  }>(),
  { audioUrl: '', variant: 'detail', mode: 'annotate', selectedId: null, zoom: 1, playhead: 0, editable: true }
)

const emit = defineEmits<{
  (e: 'select', id: number): void
  (e: 'seek', time: number): void
  (e: 'create', payload: { start: number; end: number; speaker: string }): void
  /** 拖动选中段的左右边界；拖动中持续触发，done=true 表示松手 */
  (e: 'resize', payload: { id: number; start: number; end: number; done: boolean }): void
}>()

const rulerH = 22
const wrap = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const wrapWidth = ref(1000)
const drag = ref<{ speaker: string; startTime: number; endTime: number } | null>(null)
const resizing = ref<{ id: number; edge: 'start' | 'end'; start: number; end: number } | null>(null)
const edgeHover = ref(false)
const EDGE_PX = 7
const rowH = computed(() => (props.variant === 'overview' ? 30 : 132))
const canvasWidth = computed(() => Math.max(700, Math.round(wrapWidth.value * props.zoom)))
const canvasHeight = computed(() => rulerH + props.speakers.length * rowH.value)
const secondsPerPx = computed(() => props.duration / canvasWidth.value)

let ro: ResizeObserver | null = null
let samples: Float32Array | null = null
let loadSequence = 0

function timeToX(t: number) {
  return (t / props.duration) * canvasWidth.value
}

async function loadSamples(url: string) {
  const sequence = ++loadSequence
  samples = null
  if (!url) {
    draw()
    return
  }
  try {
    const response = await fetch(url, { credentials: 'same-origin' })
    if (!response.ok) throw new Error(`audio ${response.status}`)
    const bytes = await response.arrayBuffer()
    const context = new AudioContext()
    const decoded = await context.decodeAudioData(bytes)
    await context.close()
    if (sequence !== loadSequence) return
    samples = decoded.getChannelData(0)
    draw()
  } catch {
    if (sequence === loadSequence) draw()
  }
}

function drawWaveform(mid: number, height: number) {
  const el = canvas.value
  const ctx = el?.getContext('2d')
  if (!el || !ctx) return
  const barW = 2
  ctx.fillStyle = '#8d9bad'
  for (let x = 0; x < canvasWidth.value; x += barW + 1) {
    let amp = 1
    if (samples?.length) {
      const from = Math.floor((x / canvasWidth.value) * samples.length)
      const to = Math.min(samples.length, Math.max(from + 1, Math.floor(((x + barW + 1) / canvasWidth.value) * samples.length)))
      const stride = Math.max(1, Math.floor((to - from) / 80))
      let peak = 0
      for (let i = from; i < to; i += stride) peak = Math.max(peak, Math.abs(samples[i]))
      amp = Math.max(0.7, peak * (height / 2 - 5))
    }
    ctx.fillRect(x, mid - amp, barW, amp * 2)
  }
}

function draw() {
  const el = canvas.value
  if (!el) return
  const dpr = window.devicePixelRatio || 1
  el.width = canvasWidth.value * dpr
  el.height = canvasHeight.value * dpr
  el.style.width = `${canvasWidth.value}px`
  el.style.height = `${canvasHeight.value}px`
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, canvasWidth.value, canvasHeight.value)

  ctx.fillStyle = '#fafbfc'
  ctx.fillRect(0, 0, canvasWidth.value, rulerH)
  ctx.strokeStyle = '#e5e6eb'
  ctx.beginPath()
  ctx.moveTo(0, rulerH + 0.5)
  ctx.lineTo(canvasWidth.value, rulerH + 0.5)
  ctx.stroke()

  const step = props.duration <= 10 ? 1 : props.duration <= 60 ? 5 : props.duration <= 180 ? 15 : 30
  ctx.fillStyle = '#86909c'
  ctx.font = '10px -apple-system, sans-serif'
  ctx.textBaseline = 'middle'
  for (let t = 0; t <= props.duration; t += step) {
    const x = timeToX(t)
    ctx.strokeStyle = '#d7dce3'
    ctx.beginPath()
    ctx.moveTo(x + 0.5, rulerH - 5)
    ctx.lineTo(x + 0.5, rulerH)
    ctx.stroke()
    if (props.variant === 'detail') ctx.fillText(fmtTime(t).slice(0, 5), x + 3, 10)
  }

  props.speakers.forEach((sp, row) => {
    const top = rulerH + row * rowH.value
    const mid = top + rowH.value / 2
    ctx.fillStyle = row % 2 === 0 ? '#ffffff' : '#fcfcfd'
    ctx.fillRect(0, top, canvasWidth.value, rowH.value)
    ctx.strokeStyle = '#f0f1f3'
    ctx.beginPath()
    ctx.moveTo(0, top + rowH.value - 0.5)
    ctx.lineTo(canvasWidth.value, top + rowH.value - 0.5)
    ctx.stroke()
    drawWaveform(mid, rowH.value)
  })

  props.segments.forEach((seg) => {
    const row = props.speakers.indexOf(seg.speaker)
    if (row < 0) return
    const top = rulerH + row * rowH.value + 3
    const h = rowH.value - 6
    const x = timeToX(seg.start)
    const w = Math.max(2, timeToX(seg.end) - x)
    const selected = props.selectedId === seg.id
    const fills = ['rgba(59,130,246,.18)', 'rgba(168,85,247,.18)', 'rgba(34,197,94,.18)', 'rgba(249,115,22,.18)']
    const strokes = ['#3b82f6', '#a855f7', '#22c55e', '#f97316']
    let fill = fills[row % fills.length]
    let stroke = strokes[row % strokes.length]
    if (props.mode === 'qc') {
      if (seg.status === 'passed') { fill = 'rgba(0,168,112,.18)'; stroke = '#00a870' }
      if (seg.status === 'rejected') { fill = 'rgba(225,37,27,.16)'; stroke = '#e1251b' }
      if (seg.status === 'pending') { fill = 'rgba(255,143,31,.16)'; stroke = '#ff8f1f' }
    } else {
      if (seg.status === 'draft') { fill = 'rgba(255,143,31,.18)'; stroke = '#ff8f1f' }
      if (seg.status === 'done') { fill = 'rgba(0,168,112,.16)'; stroke = '#00a870' }
    }
    ctx.fillStyle = fill
    ctx.fillRect(x, top, w, h)
    ctx.strokeStyle = selected ? '#e1251b' : stroke
    ctx.lineWidth = selected ? 2 : 1
    ctx.strokeRect(x + 0.5, top + 0.5, w - 1, h - 1)
    ctx.lineWidth = 1
    if (selected && props.editable && props.variant === 'detail') {
      ctx.fillStyle = '#e1251b'
      ctx.fillRect(x - 2, top + h / 2 - 12, 4, 24)
      ctx.fillRect(x + w - 2, top + h / 2 - 12, 4, 24)
    }

    if (w > 45 && props.variant === 'detail') {
      ctx.fillStyle = selected ? '#e1251b' : '#1d2939'
      ctx.font = '600 12px -apple-system, sans-serif'
      ctx.save()
      ctx.beginPath()
      ctx.rect(x + 2, top, w - 4, h)
      ctx.clip()
      ctx.fillText(`#${seg.idx} ${seg.speaker}`, x + 7, top + 17)
      ctx.restore()
    }
  })

  if (drag.value) {
    const row = props.speakers.indexOf(drag.value.speaker)
    const x = timeToX(Math.min(drag.value.startTime, drag.value.endTime))
    const w = Math.abs(timeToX(drag.value.endTime) - timeToX(drag.value.startTime))
    ctx.fillStyle = 'rgba(225,37,27,.12)'
    ctx.fillRect(x, rulerH + row * rowH.value + 3, w, rowH.value - 6)
    ctx.strokeStyle = '#e1251b'
    ctx.strokeRect(x + 0.5, rulerH + row * rowH.value + 3.5, w, rowH.value - 7)
  }

  const px = timeToX(props.playhead)
  ctx.strokeStyle = '#1677ff'
  ctx.beginPath()
  ctx.moveTo(px + 0.5, 0)
  ctx.lineTo(px + 0.5, canvasHeight.value)
  ctx.stroke()
  ctx.fillStyle = '#1677ff'
  ctx.beginPath()
  ctx.arc(px + 0.5, 4, 3.5, 0, Math.PI * 2)
  ctx.fill()
}

function toTime(e: PointerEvent | MouseEvent) {
  const rect = wrap.value!.getBoundingClientRect()
  const x = e.clientX - rect.left + wrap.value!.scrollLeft
  return Math.max(0, Math.min(props.duration, x * secondsPerPx.value))
}

function rowOf(e: PointerEvent | MouseEvent) {
  const rect = wrap.value!.getBoundingClientRect()
  const y = e.clientY - rect.top + wrap.value!.scrollTop - rulerH
  const idx = Math.floor(y / rowH.value)
  return props.speakers[Math.max(0, Math.min(props.speakers.length - 1, idx))]
}

function hitSegment(e: PointerEvent | MouseEvent): Segment | null {
  const t = toTime(e)
  const row = rowOf(e)
  const candidates = props.segments
    .filter((s) => s.speaker === row && t >= s.start - 0.15 && t <= s.end + 0.15)
    .sort((a, b) => b.end - b.start - (a.end - a.start))
  return candidates[0] || null
}

/** 鼠标是否在选中段的左右边界上（可拖动调整） */
function edgeAt(e: PointerEvent | MouseEvent): { seg: Segment; edge: 'start' | 'end' } | null {
  if (!props.editable || props.variant === 'overview' || props.selectedId == null) return null
  const seg = props.segments.find((s) => s.id === props.selectedId)
  if (!seg || rowOf(e) !== seg.speaker) return null
  const rect = wrap.value!.getBoundingClientRect()
  const x = e.clientX - rect.left + wrap.value!.scrollLeft
  if (Math.abs(x - timeToX(seg.start)) <= EDGE_PX) return { seg, edge: 'start' }
  if (Math.abs(x - timeToX(seg.end)) <= EDGE_PX) return { seg, edge: 'end' }
  return null
}

function onHover(e: PointerEvent) {
  if (drag.value || resizing.value) return
  edgeHover.value = !!edgeAt(e)
}

function onDown(e: PointerEvent) {
  const rect = wrap.value!.getBoundingClientRect()
  if (e.clientY - rect.top + wrap.value!.scrollTop < rulerH) {
    emit('seek', toTime(e))
    return
  }
  const edge = edgeAt(e)
  if (edge) {
    resizing.value = { id: edge.seg.id, edge: edge.edge, start: edge.seg.start, end: edge.seg.end }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return
  }
  const hit = hitSegment(e)
  if (hit) {
    // 点已选中的段：跳到点击位置；点别的段：选中并跳到段首
    const already = hit.id === props.selectedId
    emit('select', hit.id)
    emit('seek', already ? toTime(e) : hit.start)
    return
  }
  if (!props.editable || props.variant === 'overview') {
    emit('seek', toTime(e))
    return
  }
  drag.value = { speaker: rowOf(e), startTime: toTime(e), endTime: toTime(e) }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

function onMove(e: PointerEvent) {
  const r = resizing.value
  if (r) {
    const t = Number(toTime(e).toFixed(2))
    if (r.edge === 'start') r.start = Math.min(t, r.end - 0.05)
    else r.end = Math.max(t, r.start + 0.05)
    emit('resize', { id: r.id, start: Number(r.start.toFixed(2)), end: Number(r.end.toFixed(2)), done: false })
    return
  }
  if (!drag.value) return
  drag.value.endTime = toTime(e)
  draw()
}

function onUp() {
  window.removeEventListener('pointermove', onMove)
  window.removeEventListener('pointerup', onUp)
  const r = resizing.value
  if (r) {
    resizing.value = null
    emit('resize', { id: r.id, start: Number(r.start.toFixed(2)), end: Number(r.end.toFixed(2)), done: true })
    return
  }
  if (!drag.value) return
  const d = drag.value
  drag.value = null
  const start = Math.min(d.startTime, d.endTime)
  const end = Math.max(d.startTime, d.endTime)
  if (end - start >= 0.35) {
    emit('create', { start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), speaker: d.speaker })
  }
  draw()
}

watch(
  () => [props.segments, props.selectedId, props.zoom, props.playhead, props.duration, props.speakers],
  () => draw(),
  { deep: true }
)
watch(() => props.audioUrl, loadSamples)

onMounted(() => {
  if (wrap.value) {
    wrapWidth.value = wrap.value.clientWidth
    ro = new ResizeObserver(() => {
      if (wrap.value) wrapWidth.value = wrap.value.clientWidth
      draw()
    })
    ro.observe(wrap.value)
  }
  loadSamples(props.audioUrl)
  draw()
})

onBeforeUnmount(() => {
  loadSequence += 1
  ro?.disconnect()
  window.removeEventListener('pointermove', onMove)
  window.removeEventListener('pointerup', onUp)
})

defineExpose({ draw })
</script>

<template>
  <div ref="wrap" class="wave-wrap" :class="[variant, { 'edge-hover': edgeHover || resizing }]" @pointerdown="onDown" @pointermove="onHover">
    <canvas ref="canvas" style="display: block"></canvas>
  </div>
</template>

<style scoped>
.wave-wrap {
  position: relative;
  overflow-x: auto;
  overflow-y: hidden;
  background: #fff;
  cursor: crosshair;
  border-bottom: 1px solid var(--line);
  user-select: none;
}
.wave-wrap.overview { cursor: pointer; border-bottom: 0; }
.wave-wrap.edge-hover { cursor: ew-resize; }
</style>
