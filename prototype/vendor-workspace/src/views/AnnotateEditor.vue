<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Waveform from '@/components/Waveform.vue'
import Modal from '@/components/Modal.vue'
import { db, fmtDuration, fmtTime, segmentStats } from '@/api/state'
import type { Segment, Task } from '@/api/types'
import { vendorApi } from '@/api/vendor'
import { toTask } from '@/api/sync'
import { toast } from '@/composables/toast'
import ReferenceTexts from '@/components/ReferenceTexts.vue'

const route = useRoute()
const router = useRouter()
const pid = Number(route.params.pid)
const tid = Number(route.params.tid)
const task = ref<Task | null>(null)
const reference = ref({ dialectText: '', standardText: '' })
const audio = ref<HTMLAudioElement | null>(null)

const selectedId = ref<number | null>(null)
const filter = ref<'all' | 'pending' | 'draft' | 'done'>('all')
const speakerFilter = ref('全部说话人')
const easyOnly = ref(false)
const zoom = ref(1)
const playhead = ref(0)
const playing = ref(false)
const speed = ref(1)
const savedAt = ref('未保存')
const dirty = ref(false)
const editText = ref('')
const sideTab = ref<'list' | 'rules'>('list')
const showReset = ref(false)
const showSubmitFail = ref(false)
const showDict = ref(false)
const showRules = ref(false)
const footOpen = ref(true)
const saving = ref(false)
let audioErrorNotified = false

onMounted(async () => {
  try {
    const data = await vendorApi.annotation(tid)
    reference.value = data.reference || { dialectText: '', standardText: '' }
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
    selectedId.value = task.value.segments[0]?.id ?? null
    savedAt.value = data.annotation?.updatedAt || '未保存'
  } catch (e) {
    toast((e as Error).message || '标注数据加载失败', 'err')
  }
})

const speakers = computed(() => {
  const set = new Set((task.value?.segments || []).map((s) => s.speaker))
  return Array.from(set).sort()
})
const selected = computed<Segment | undefined>(() => task.value?.segments.find((s) => s.id === selectedId.value))
const stats = computed(() => segmentStats(task.value?.segments || []))
const list = computed(() => {
  let rows = task.value?.segments || []
  if (filter.value === 'pending') rows = rows.filter((s) => s.status === 'pending')
  if (filter.value === 'draft') rows = rows.filter((s) => s.status === 'draft')
  if (filter.value === 'done') rows = rows.filter((s) => s.status === 'done')
  if (speakerFilter.value !== '全部说话人') rows = rows.filter((s) => s.speaker === speakerFilter.value)
  if (easyOnly.value) rows = rows.filter((s) => s.easy)
  return rows
})

watch(selected, (s) => {
  editText.value = s?.text ?? ''
})
watch(speed, (value) => {
  if (audio.value) audio.value.playbackRate = value
})

function seek(time: number) {
  if (!task.value) return
  const value = Math.max(0, Math.min(task.value.duration, Number(time) || 0))
  playhead.value = value
  const player = audio.value
  if (!player) return
  if (player.readyState >= 1) player.currentTime = value
  else player.addEventListener('loadedmetadata', () => { player.currentTime = value }, { once: true })
}

function select(id: number, movePlayhead = true) {
  selectedId.value = id
  const s = task.value?.segments.find((x) => x.id === id)
  if (s && movePlayhead) seek(s.start)
}

function onCreate(p: { start: number; end: number; speaker: string }) {
  if (!task.value) return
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
  toast(`已在 ${p.speaker} 轨道新建拉框`, 'ok')
}

function markDirty() {
  dirty.value = true
}

function applyText() {
  const s = selected.value
  if (!s) return
  s.text = editText.value
  markDirty()
}

function onTranscriptInput(s: Segment) {
  selectedId.value = s.id
  editText.value = s.text
  if (!s.text.trim() && s.status === 'done') s.status = 'draft'
  markDirty()
}

function setStatus(status: Segment['status']) {
  const s = selected.value
  if (!s) return
  applyText()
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
  toast('已删除拉框', 'info')
}

async function saveDraft() {
  applyText()
  if (!task.value) return
  saving.value = true
  try {
    const resp = await vendorApi.saveAnnotation(tid, task.value.segments)
    savedAt.value = resp.savedAt || new Date().toLocaleTimeString('zh-CN', { hour12: false })
    dirty.value = false
    toast('草稿已保存', 'ok')
  } catch (e) {
    toast((e as Error).message || '保存失败', 'err')
  } finally {
    saving.value = false
  }
}

function nextOf(status: Segment['status']) {
  if (!task.value) return
  const rows = task.value.segments
  const start = rows.findIndex((s) => s.id === selectedId.value)
  const ordered = [...rows.slice(start + 1), ...rows.slice(0, start + 1)]
  const hit = ordered.find((s) => s.status === status)
  if (hit) select(hit.id)
  else toast(status === 'pending' ? '没有待标注的转写框了' : '没有草稿状态的转写框了', 'info')
}

function nextSegment(direction: number) {
  if (!task.value?.segments.length) return
  const index = task.value.segments.findIndex((s) => s.id === selectedId.value)
  const next = (index + direction + task.value.segments.length) % task.value.segments.length
  select(task.value.segments[next].id)
}

async function submit() {
  if (!task.value) return
  applyText()
  const done = task.value.segments.filter((s) => s.status === 'done' && s.text.trim())
  if (done.length !== task.value.segments.length) {
    showSubmitFail.value = true
    return
  }
  saving.value = true
  try {
    await vendorApi.submitAnnotation(tid, task.value.segments)
  } catch (e) {
    toast((e as Error).message || '提交失败', 'err')
    saving.value = false
    return
  }
  saving.value = false
  task.value.status = '待质检'
  task.value.submittedAt = new Date().toLocaleString('zh-CN', { hour12: false })
  db.tasks.forEach((t) => {
    if (t.id === task.value?.id) Object.assign(t, task.value)
  })
  toast('标注已提交，任务进入质检队列', 'ok')
  setTimeout(() => router.push(`/vendor/project/${pid}/long-audio`), 400)
}

function doReset() {
  if (!task.value) return
  task.value.segments.forEach((s) => {
    s.text = ''
    s.status = 'pending'
  })
  showReset.value = false
  selectedId.value = task.value.segments[0]?.id ?? null
  savedAt.value = '未保存'
  dirty.value = true
  toast('已重置，转写框恢复为待标注', 'info')
}

async function togglePlay() {
  const player = audio.value
  if (!player || !task.value) {
    toast('音频尚未加载完成，请稍后重试', 'err')
    return
  }
  if (playing.value) {
    stop()
    return
  }
  if (player.ended || playhead.value >= task.value.duration) seek(0)
  player.playbackRate = speed.value
  try {
    await player.play()
  } catch {
    toast('浏览器未能播放音频，请再次点击播放或检查浏览器声音权限', 'err')
  }
}

function stop() {
  audio.value?.pause()
  playing.value = false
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
  if (!playing.value) void togglePlay()
}

function fullLength() {
  zoom.value = 1
  seek(0)
}

onBeforeUnmount(stop)
</script>

<template>
  <div v-if="task" class="editor">
    <audio
      v-if="task.mediaUrl"
      ref="audio"
      :src="task.mediaUrl"
      preload="auto"
      @timeupdate="playhead = audio?.currentTime || 0"
      @play="playing = true"
      @pause="playing = false"
      @ended="playing = false"
      @error="onAudioError"
    ></audio>

    <div class="ed-head">
      <button class="btn ghost sm" @click="router.push(`/vendor/project/${pid}/long-audio`)">← 返回</button>
      <span class="task-no">任务 #{{ task.id }}</span>
      <span class="mono muted">（{{ fmtDuration(task.duration) }}）</span>
      <span class="tag blue">人工标注</span>
      <div class="spacer"></div>
      <span class="save-state" :class="{ dirty }"><i></i>{{ dirty ? '编辑中…' : `已保存 ${savedAt}` }}</span>
      <button class="btn sm" @click="showReset = true">重置重做</button>
      <button class="btn sm" @click="showDict = true">方言辞典</button>
      <button class="btn sm" @click="showRules = true">作业规则</button>
      <button class="btn sm" :disabled="saving" @click="saveDraft">保存草稿</button>
      <button class="btn sm primary" :disabled="saving" @click="submit">提交标注</button>
    </div>

    <div class="ed-body">
      <div class="ed-main">
        <div class="wave-overview">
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
          @select="select"
          @seek="seek"
          @create="onCreate"
        />
        <div class="wave-hint">选择或拖动片段以查看精确时间，在波形空白处拖拽可新建拉框</div>

        <div class="transport">
          <span class="mono time">{{ fmtTime(playhead) }} / {{ fmtTime(task.duration) }}</span>
          <div class="transport-center">
            <button class="icon-btn" title="后退 5 秒" @click="seek(playhead - 5)">↺</button>
            <button class="icon-btn" title="上一框" @click="nextSegment(-1)">|◀</button>
            <button class="play" :title="playing ? '暂停' : '播放'" @click="togglePlay">{{ playing ? '❙❙' : '▶' }}</button>
            <button class="icon-btn" title="下一框" @click="nextSegment(1)">▶|</button>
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

        <div class="speaker-bar">
          <span class="speaker-title">说话人样本</span>
          <button v-for="sp in speakers" :key="sp" class="speaker-chip" @click="playSpeaker(sp)">
            <i></i>{{ sp }} <span>{{ task.segments.filter((s) => s.speaker === sp).length }}</span><b>▶</b>
          </button>
          <button class="speaker-add" @click="addSpeaker">＋ 新建说话人</button>
        </div>

        <ReferenceTexts class="ref-block" :dialect="reference.dialectText" :standard="reference.standardText" />

        <div class="seg-edit" :class="{ none: !selected }">
          <template v-if="selected">
            <div class="segment-meta">
              <span class="segment-no">#{{ selected.idx }}</span>
              <select v-model="selected.speaker" class="select sm" @change="markDirty">
                <option v-for="sp in speakers" :key="sp">{{ sp }}</option>
              </select>
              <label>起 <input v-model.number="selected.start" type="number" step="0.01" class="input sm" @change="markDirty" /></label>
              <label>止 <input v-model.number="selected.end" type="number" step="0.01" class="input sm" @change="markDirty" /></label>
            </div>
            <textarea v-model="editText" class="textarea" rows="2" placeholder="请输入该拉框的转写文本" @input="markDirty"></textarea>
            <div class="segment-actions">
              <button class="btn sm" @click="setStatus('draft')">存为草稿</button>
              <button class="btn sm primary" @click="setStatus('done')">标记完成</button>
              <button class="btn sm ghost danger" @click="removeSeg">删除</button>
            </div>
          </template>
          <div v-else class="muted">点击波形上的拉框开始编辑，或在轨道空白处拖拽新建拉框</div>
        </div>

        <div class="ed-foot" :class="{ collapsed: !footOpen }">
          <div class="foot-head">
            <b>全部转写框（共 {{ task.segments.length }} 框）</b>
            <div class="spacer"></div>
            <span class="muted">已标注 {{ stats.done }} / 草稿 {{ stats.draft }} / 待标注 {{ stats.pending }}</span>
            <button class="btn sm ghost" @click="footOpen = !footOpen">{{ footOpen ? '收起 ▾' : '展开 ▴' }}</button>
          </div>
          <div v-show="footOpen" class="transcript-list">
            <div
              v-for="s in task.segments"
              :key="s.id"
              class="transcript-row"
              :class="{ selected: s.id === selectedId }"
              @click="select(s.id)"
            >
              <div class="transcript-meta">
                <span class="mono">#{{ s.idx }} {{ fmtTime(s.start) }}–{{ fmtTime(s.end) }}</span>
                <span>{{ s.speaker }}</span>
                <span class="status-text" :class="s.status">{{ s.status === 'done' ? '已完成' : s.status === 'draft' ? '草稿' : '待标注' }}</span>
              </div>
              <textarea
                v-model="s.text"
                rows="2"
                placeholder="（空）点击输入转写文本"
                @focus="select(s.id, false)"
                @click.stop
                @input="onTranscriptInput(s)"
              ></textarea>
            </div>
          </div>
        </div>
      </div>

      <aside class="ed-side">
        <div class="side-tabs">
          <div :class="{ on: sideTab === 'list' }" @click="sideTab = 'list'">拉框列表</div>
          <div :class="{ on: sideTab === 'rules' }" @click="sideTab = 'rules'">标注规则</div>
        </div>
        <template v-if="sideTab === 'list'">
          <div class="side-title">拉框列表（{{ task.segments.length }}）</div>
          <div class="side-stats">
            <span class="done">已标注 {{ stats.done }}</span>
            <span class="draft">草稿 {{ stats.draft }}</span>
            <span class="pending">待标注 {{ stats.pending }}</span>
          </div>
          <div class="side-filter">
            <div class="next-actions">
              <button class="btn sm" @click="nextOf('pending')">→ 下一个待标注</button>
              <button class="btn sm" @click="nextOf('draft')">→ 下一个草稿</button>
            </div>
            <div class="chips">
              <span :class="{ on: filter === 'all' }" @click="filter = 'all'">全部</span>
              <span :class="{ on: filter === 'pending' }" @click="filter = 'pending'">待标注</span>
              <span :class="{ on: filter === 'draft' }" @click="filter = 'draft'">草稿</span>
              <span :class="{ on: filter === 'done' }" @click="filter = 'done'">已完成</span>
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
                <span class="status-text" :class="s.status">{{ s.status === 'done' ? '已完成' : s.status === 'draft' ? '草稿' : '待标注' }}</span>
              </div>
              <div class="row-speaker"><i></i>{{ s.speaker }}</div>
              <div class="row-text" :class="{ empty: !s.text }">{{ s.text || '（空）' }}</div>
            </div>
            <div v-if="!list.length" class="empty">当前筛选下没有拉框</div>
          </div>
        </template>
        <div v-else class="rules-pane">
          <h4>长音频拉框标注规则</h4>
          <ol>
            <li>按说话人分轨，同一时间只允许一个主说话人轨道。</li>
            <li>拉框边界需贴合人声，前后留白不超过 0.3 秒。</li>
            <li>转写文本需完整保留语气词、口语重复与停顿标记。</li>
            <li>超过 2 秒的静音段需拉框并标注为「静音」。</li>
            <li>多人重叠说话时，在重叠区间为上一位说话人补结束边界。</li>
            <li>不确定的方言词汇先按听到的发音转写，再在方言辞典中登记。</li>
          </ol>
        </div>
      </aside>
    </div>

    <Modal v-if="showReset" title="重置重做" @close="showReset = false">
      将清空当前任务的全部转写文本，并把 {{ task.segments.length }} 个拉框恢复为「待标注」。该操作不可撤销。
      <template #foot><button class="btn" @click="showReset = false">取消</button><button class="btn primary" @click="doReset">确认重置</button></template>
    </Modal>
    <Modal v-if="showSubmitFail" title="暂时无法提交" @close="showSubmitFail = false">
      <p style="margin: 0 0 10px">还有 {{ task.segments.length - stats.done }} 个转写框未完成：</p>
      <p class="muted" style="margin: 0">待标注 {{ stats.pending }} 框 · 草稿 {{ stats.draft }} 框。请全部标记完成后重新提交。</p>
      <template #foot><button class="btn primary" @click="showSubmitFail = false">去处理</button></template>
    </Modal>
    <Modal v-if="showDict" title="方言辞典" @close="showDict = false">
      <table class="table"><thead><tr><th>方言词</th><th>标准写法</th><th>备注</th></tr></thead><tbody>
        <tr><td>晓得咯</td><td>知道了</td><td>西南官话常见语气</td></tr><tr><td>莫得</td><td>没有</td><td>川渝片区</td></tr><tr><td>搞么子</td><td>做什么</td><td>湘语影响区</td></tr>
      </tbody></table>
      <template #foot><button class="btn" @click="showDict = false">关闭</button></template>
    </Modal>
    <Modal v-if="showRules" title="作业规则" @close="showRules = false">
      <ol style="line-height: 1.9; padding-left: 18px; margin: 0"><li>每框必须填写完整转写文本后才能提交。</li><li>说话人切换需新建拉框，不可跨轨合并。</li><li>提交后进入质检，被拒需在返修工作台处理。</li><li>单任务返修超过 3 次将触发质量复核。</li></ol>
      <template #foot><button class="btn" @click="showRules = false">知道了</button></template>
    </Modal>
  </div>
</template>

<style scoped>
.editor { display: flex; flex-direction: column; height: 100vh; min-height: 600px; background: #fff; color: #1d2939; }
.editor > audio { display: none; }
.ed-head { min-height: 52px; flex: 0 0 52px; display: flex; align-items: center; gap: 10px; padding: 0 18px; border-bottom: 1px solid var(--line); background: #fff; }
.task-no { font-weight: 600; font-size: 15px; }
.save-state { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-3); margin-right: 4px; }
.save-state i { width: 6px; height: 6px; border-radius: 50%; background: var(--success); }
.save-state.dirty i { background: var(--warning); }
.ed-body { flex: 1; display: flex; min-height: 0; }
.ed-main { flex: 1; min-width: 0; overflow-y: auto; display: flex; flex-direction: column; }
.wave-overview { flex: 0 0 auto; padding: 8px 12px 0; background: #fafbfc; border-bottom: 1px solid #edf0f3; }
.wave-hint { padding: 8px 16px; color: #98a2b3; font-size: 12px; }
.transport { min-height: 58px; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px; padding: 0 18px; }
.transport-center { display: flex; align-items: center; gap: 10px; }
.time { font-size: 12px; color: #475467; }
.play { width: 42px; height: 42px; border-radius: 50%; border: 0; background: #1677ff; color: #fff; cursor: pointer; font-size: 16px; box-shadow: 0 3px 8px rgba(22,119,255,.22); }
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
.segment-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.segment-meta label { display: flex; align-items: center; gap: 4px; color: #667085; font-size: 12px; }
.segment-meta input { width: 68px; }
.segment-no { color: #e1251b; font-weight: 600; }
.textarea { width: 100%; resize: vertical; min-height: 48px; }
.ref-block { margin: 8px 0; }
.segment-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.danger { color: var(--danger); }
.ed-foot { flex: 1; min-height: 160px; background: #fff; }
.foot-head { display: flex; align-items: center; gap: 10px; padding: 12px 18px 8px; font-size: 13px; }
.transcript-list { padding: 0 14px 18px; }
.transcript-row { border: 1px solid transparent; border-radius: 5px; padding: 9px 10px; cursor: pointer; }
.transcript-row:hover { background: #fafbfc; }
.transcript-row.selected { border-color: #91caff; background: #f0f7ff; }
.transcript-meta { display: flex; align-items: center; gap: 12px; margin-bottom: 5px; color: #667085; font-size: 11px; }
.transcript-row textarea { width: 100%; border: 0; outline: 0; resize: vertical; background: transparent; color: #1677ff; font: 13px/1.8 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
.status-text.done { color: #00a870; }
.status-text.draft { color: #1677ff; }
.status-text.pending { color: #d46b08; }
.ed-side { width: 370px; flex: 0 0 370px; border-left: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
.side-tabs { display: flex; flex: 0 0 42px; border-bottom: 1px solid var(--line); }
.side-tabs > div { flex: 1; display: grid; place-items: center; font-size: 13px; cursor: pointer; color: #667085; border-bottom: 2px solid transparent; }
.side-tabs > div.on { color: #1677ff; border-bottom-color: #1677ff; }
.side-title { padding: 14px 16px 8px; font-size: 14px; font-weight: 600; }
.side-stats { display: flex; gap: 22px; padding: 4px 16px 12px; font-size: 12px; }
.side-stats span::before { content: ''; display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 5px; background: currentColor; }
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
.rules-pane { padding: 16px; overflow: auto; font-size: 12px; line-height: 1.8; }
.rules-pane h4 { margin: 0 0 8px; font-size: 13px; }
.rules-pane ol { padding-left: 16px; margin: 0; color: #667085; }
.empty { padding: 30px 10px; text-align: center; color: #98a2b3; }
@media (max-width: 1100px) {
  .ed-side { width: 320px; flex-basis: 320px; }
  .seg-edit { grid-template-columns: 1fr; }
  .zoom-controls .range, .zoom-controls .muted { display: none; }
}
</style>
