<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Waveform from '@/components/Waveform.vue'
import Modal from '@/components/Modal.vue'
import { db, fmtDuration, fmtTime, segmentStats } from '@/api/state'
import { ERROR_TYPES } from '@/api/types'
import type { Segment, Task } from '@/api/types'
import { vendorApi, type QianchengChecks } from '@/api/vendor'
import { toTask } from '@/api/sync'
import { toast } from '@/composables/toast'
import ReferenceTexts from '@/components/ReferenceTexts.vue'
import { QIANCHENG_RULES } from '@/utils/qiancheng'

const route = useRoute()
const router = useRouter()
const pid = computed(() => Number(route.params.pid))
const tid = computed(() => Number(route.params.tid))
const listPath = computed(() => `/vendor/project/${pid.value}/long-audio-review`)
const task = ref<Task | null>(null)
const audio = ref<HTMLAudioElement | null>(null)

const selectedId = ref<number | null>(null)
const filter = ref<'all' | 'pending' | 'rejected'>('all')
const speakerFilter = ref('全部说话人')
const sideTab = ref<'list' | 'rules'>('list')
const playhead = ref(0)
const playing = ref(false)
const speed = ref(1)
const zoom = ref(1)
const qcNode = ref('质检节点 A')
const rejectTarget = ref<Segment | null>(null)
const rejectReason = ref<string>(ERROR_TYPES[0])
const rejectNote = ref('')
const showAllReject = ref(false)
const allRejectReason = ref('整体质量不达标')
const submitting = ref(false)
const reference = ref({ dialectText: '', standardText: '' })
/** 拾音导入的任务按千城交付质检：逐段明确判定，用千城打回原因 */
const checks = ref<QianchengChecks | null>(null)
const qcMode = computed(() => checks.value?.mode === 'qiancheng')
const reasons = computed<string[]>(() => (qcMode.value && checks.value?.qcReasons?.length ? checks.value.qcReasons : [...ERROR_TYPES]))
const wholeReasons = computed(() => (qcMode.value ? reasons.value : ['整体质量不达标', '说话人标注混乱', '转写文本与音频不符', '标注规则理解偏差']))
const allRejectNote = ref('')

async function load() {
  stop()
  task.value = null
  try {
    const data = await vendorApi.annotation(tid.value)
    reference.value = data.reference || { dialectText: '', standardText: '' }
    checks.value = data.checks || null
    const fresh = data.checks?.mode === 'qiancheng' ? 'pending' : 'passed'
    task.value = {
      ...toTask(data.task),
      segments: (data.segments || []).map((s: any) => ({
        id: s.id,
        idx: s.idx,
        start: s.start,
        end: s.end,
        speaker: s.speaker,
        // 千城任务每段都要质检员明确点通过 / 拒绝；长音频多段任务沿用默认通过
        status: s.status === 'draft' || s.status === 'done' || s.status === 'pending' ? fresh : s.status,
        text: s.text,
        qcNote: s.qcNote || '',
        easy: Boolean(s.easy)
      }))
    }
    qcNode.value = data.task?.qcNode || '质检节点 A'
    allRejectReason.value = wholeReasons.value[0]
  } catch (e) {
    toast((e as Error).message || '质检数据加载失败', 'err')
  }
  selectedId.value = task.value?.segments[0]?.id ?? null
  if (task.value && selectedId.value != null) seek(task.value.segments[0].start)
}

const speakers = computed(() => Array.from(new Set((task.value?.segments || []).map((s) => s.speaker))).sort())
const stats = computed(() => segmentStats(task.value?.segments || [], 'qc'))
const selected = computed(() => task.value?.segments.find((s) => s.id === selectedId.value))

const list = computed(() => {
  let rows = task.value?.segments || []
  if (filter.value === 'pending') rows = rows.filter((s) => s.status === 'pending')
  if (filter.value === 'rejected') rows = rows.filter((s) => s.status === 'rejected')
  if (speakerFilter.value !== '全部说话人') rows = rows.filter((s) => s.speaker === speakerFilter.value)
  return rows
})

function select(id: number) {
  selectedId.value = id
  const s = task.value?.segments.find((x) => x.id === id)
  if (s) seek(s.start)
}

async function pass(seg: Segment) {
  try {
    await vendorApi.segmentQc(seg.id, { result: 'passed' })
  } catch (e) {
    toast((e as Error).message || '操作失败', 'err')
    return
  }
  seg.status = 'passed'
  seg.qcNote = ''
  toast(`#${seg.idx} 已通过`, 'ok')
}

async function askReject(seg: Segment) {
  rejectTarget.value = seg
  rejectReason.value = reasons.value[0]
  rejectNote.value = ''
}

async function confirmReject() {
  const seg = rejectTarget.value
  if (!seg) return
  const reason = rejectReason.value
  const note = rejectNote.value
  try {
    await vendorApi.segmentQc(seg.id, { result: 'rejected', reason, comment: note })
  } catch (e) {
    toast((e as Error).message || '操作失败', 'err')
    return
  }
  seg.status = 'rejected'
  seg.qcNote = `${reason}${note ? ' · ' + note : ''}`
  rejectTarget.value = null
  toast(`#${seg.idx} 已拒绝：${seg.qcNote}`, 'info')
}

function nextOf(status: Segment['status']) {
  if (!task.value) return
  const rows = task.value.segments
  const start = rows.findIndex((s) => s.id === selectedId.value)
  const ordered = [...rows.slice(start + 1), ...rows.slice(0, start + 1)]
  const hit = ordered.find((s) => s.status === status)
  if (hit) select(hit.id)
  else toast(status === 'pending' ? '没有待质检的转写框了' : '没有被拒绝的转写框', 'info')
}

/** 千城单句：一键通过本条并提交，打开下一条待质检 */
async function passAndNext() {
  if (!task.value || submitting.value) return
  const pending = task.value.segments.filter((s) => s.status === 'pending')
  if (pending.length > 1) {
    toast(`还有 ${pending.length} 段未质检，请逐段判定`, 'err')
    return
  }
  pending.forEach((s) => {
    s.status = 'passed'
    s.qcNote = ''
  })
  await submitNode(true)
}

async function openNext() {
  try {
    const q = (await vendorApi.qcQueue(pid.value)).tasks.filter((t: any) => t.id !== tid.value)
    q.sort((a: any, b: any) => a.id - b.id)
    if (q.length) {
      router.push(`${listPath.value}/${q[0].id}`)
      return
    }
    toast('质检队列已清空', 'info')
  } catch {
    /* 取不到队列就回列表 */
  }
  router.push(listPath.value)
}

async function submitNode(goNext = false) {
  if (!task.value || !stats.value) return
  if (stats.value.pending > 0) {
    toast(`还有 ${stats.value.pending} 框未质检`, 'err')
    return
  }
  const rejected = stats.value.rejected > 0
  submitting.value = true
  try {
    await vendorApi.submitQc(tid.value, {
      // 拒绝的段在点拒绝时已逐段落库（含原因）；这里只补通过的段
      segments: task.value.segments.filter((s) => s.status !== 'rejected').map((s) => ({ id: s.id, result: 'passed' })),
      result: rejected ? 'rejected' : 'approved',
      score: Math.round(((task.value.segments.length - stats.value.rejected) / task.value.segments.length) * 100)
    })
  } catch (e) {
    toast((e as Error).message || '提交失败', 'err')
    submitting.value = false
    return
  }
  submitting.value = false
  task.value.status = rejected ? '已退回' : '已通过'
  task.value.qcNode = qcNode.value
  toast(rejected ? '已提交，任务退回标注员返修' : '已提交，质检通过', 'ok')
  if (goNext) await openNext()
  else setTimeout(() => router.push(listPath.value), 400)
}

async function submitAllReject() {
  if (!task.value) return
  submitting.value = true
  try {
    await vendorApi.submitQc(tid.value, {
      result: 'rejected',
      scope: 'whole',
      reason: allRejectReason.value,
      comment: allRejectNote.value.trim() ? `${allRejectReason.value}：${allRejectNote.value.trim()}` : allRejectReason.value
    })
  } catch (e) {
    toast((e as Error).message || '打回失败', 'err')
    submitting.value = false
    return
  }
  submitting.value = false
  task.value.status = '已退回'
  task.value.segments.forEach((s) => {
    s.status = 'rejected'
    s.qcNote = allRejectReason.value
  })
  showAllReject.value = false
  toast('已打回，任务进入返修队列', 'ok')
  if (qcMode.value) await openNext()
  else setTimeout(() => router.push(listPath.value), 400)
}

function seek(time: number) {
  if (!task.value) return
  const value = Math.max(0, Math.min(task.value.duration, Number(time) || 0))
  playhead.value = value
  if (audio.value) audio.value.currentTime = value
}

async function togglePlay() {
  const player = audio.value
  if (!player || !task.value) {
    toast('音频尚未加载完成，请稍后重试', 'err')
    return
  }
  if (playing.value) return stop()
  if (player.ended || playhead.value >= task.value.duration) seek(0)
  player.playbackRate = speed.value
  try {
    await player.play()
  } catch {
    toast('浏览器未能播放音频，请再次点击播放', 'err')
  }
}

let stopAt: number | null = null
let raf = 0

function stop() {
  audio.value?.pause()
  stopAt = null
  playing.value = false
  cancelAnimationFrame(raf)
}

function tick() {
  const p = audio.value
  if (!p) return
  playhead.value = p.currentTime
  if (stopAt != null && p.currentTime >= stopAt) {
    p.pause()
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

/** 只播当前段：段尾自动停 */
async function playSegment() {
  const s = selected.value
  if (playing.value) return stop()
  if (!s) return togglePlay()
  seek(s.start)
  await togglePlay()
  stopAt = s.end
}

function onKey(e: KeyboardEvent) {
  if (!task.value || rejectTarget.value || showAllReject.value) return
  const mod = e.ctrlKey || e.metaKey
  if (e.key === 'Tab' && !mod && !e.altKey && !e.shiftKey) {
    e.preventDefault()
    void playSegment()
  } else if (mod && e.key === 'Enter' && qcMode.value) {
    e.preventDefault()
    void passAndNext()
  }
}

onMounted(() => {
  void load()
  window.addEventListener('keydown', onKey)
})
watch(tid, (v, old) => {
  if (v && v !== old) void load()
})
onBeforeUnmount(() => {
  stop()
  window.removeEventListener('keydown', onKey)
})
</script>

<template>
  <div v-if="task" class="editor">
    <audio
      v-if="task.mediaUrl"
      ref="audio"
      :src="task.mediaUrl"
      preload="auto"
      style="display: none"
      @timeupdate="playhead = audio?.currentTime || 0"
      @play="onPlay"
      @pause="playing = false"
      @ended="playing = false"
      @error="playing = false; toast('音频加载失败，请刷新页面后重试', 'err')"
    ></audio>
    <div class="ed-head">
      <button class="btn ghost sm" @click="router.push(listPath)">← 返回</button>
      <span class="task-no">#{{ task.id }}</span>
      <span class="mono muted">{{ fmtDuration(task.duration) }}</span>
      <span class="tag orange">质检中</span>
      <span v-if="qcMode" class="tag orange">千城 · 单句</span>
      <span v-if="checks?.invalid" class="tag gray">标注员判无效</span>
      <div class="spacer"></div>
      <template v-if="qcMode">
        <span class="muted" style="font-size: 12px">标注员 {{ task.assignee }}</span>
        <button class="btn sm" :disabled="submitting" @click="showAllReject = true">打回</button>
        <button
          class="btn sm primary"
          :disabled="submitting"
          title="Ctrl + Enter"
          @click="stats.rejected ? submitNode(true) : passAndNext()"
        >{{ stats.rejected ? '提交退回并下一条' : '通过并下一条' }}</button>
      </template>
      <template v-else>
        <span class="muted" style="font-size: 12px">质检节点</span>
        <select v-model="qcNode" class="select sm">
          <option>质检节点 A</option>
          <option>质检节点 B</option>
        </select>
        <button class="btn sm" :disabled="submitting" @click="showAllReject = true">整体打回</button>
        <button class="btn sm" :disabled="submitting" @click="submitNode(false)">提交节点</button>
        <button class="btn sm primary" :disabled="submitting" @click="submitNode(true)">提交并下一条</button>
      </template>
    </div>
    <div v-if="checks?.invalid" class="banner invalid">
      <b>标注员标记无效</b>
      <span>{{ checks.invalid.reason }}<template v-if="checks.invalid.note">：{{ checks.invalid.note }}</template></span>
      <span class="muted">通过 = 同意不交付；判断有误请打回</span>
    </div>

    <div class="ed-body">
      <div class="ed-main">
        <div class="transport">
          <button class="play" @click="togglePlay">{{ playing ? '❙❙' : '▶' }}</button>
          <span class="mono time">{{ fmtTime(playhead) }} / {{ fmtTime(task.duration) }}</span>
          <input v-model.number="playhead" type="range" min="0" :max="task.duration" step="0.1" class="range grow" @input="seek(playhead)" />
          <select v-model.number="speed" class="select sm" @change="audio && (audio.playbackRate = speed)">
            <option :value="0.5">0.5x</option><option :value="1">1.0x</option>
            <option :value="1.5">1.5x</option><option :value="2">2.0x</option>
          </select>
          <span class="muted" style="font-size: 12px">缩放</span>
          <input v-model.number="zoom" type="range" min="1" max="6" step="0.5" class="range" style="width: 80px" />
          <button class="btn sm ghost" @click="zoom = 1; seek(0)">全长</button>
          <button class="btn sm" title="Tab" @click="playSegment">▶ 只播本段</button>
        </div>

        <Waveform
          :duration="task.duration"
          :segments="task.segments"
          :speakers="speakers"
          :audio-url="task.mediaUrl"
          :selected-id="selectedId"
          :zoom="zoom"
          :playhead="playhead"
          mode="qc"
          :editable="false"
          @select="select"
          @seek="seek"
        />

        <ReferenceTexts class="ref-block" :dialect="reference.dialectText" :standard="reference.standardText" />
        <div v-if="qcMode && checks && (checks.errors.length || checks.warnings.length)" class="qc-checks">
          <b>千城检查</b>
          <span v-for="e in checks.errors" :key="'e' + e" class="err">✕ {{ e }}</span>
          <span v-for="w in checks.warnings" :key="'w' + w" class="warn">! {{ w }}</span>
        </div>
        <div v-else-if="qcMode && checks" class="qc-checks ok">✓ 千城检查全部通过</div>

        <div class="qc-bar">
          <template v-if="selected">
            <span class="tag red">#{{ selected.idx }}</span>
            <span class="muted" style="font-size: 12px">{{ selected.speaker }} · {{ fmtTime(selected.start) }} - {{ fmtTime(selected.end) }}</span>
            <div class="qc-text" :class="{ big: qcMode }">{{ selected.text }}</div>
            <span v-if="selected.qcNote" class="tag orange">拒绝原因：{{ selected.qcNote }}</span>
            <div class="spacer"></div>
            <span v-if="selected.status === 'pending'" class="tag orange">待判定</span>
            <button class="btn sm" :class="{ primary: selected.status !== 'passed' }" @click="pass(selected)">{{ selected.status === 'passed' ? '✓ 已通过' : '通过' }}</button>
            <button class="btn sm danger" @click="askReject(selected)">拒绝</button>
          </template>
          <span v-else class="muted">点击拉框进行质检</span>
        </div>
      </div>

      <aside class="ed-side">
        <div class="side-tabs">
          <div :class="{ on: sideTab === 'list' }" @click="sideTab = 'list'">拉框列表</div>
          <div :class="{ on: sideTab === 'rules' }" @click="sideTab = 'rules'">标注规则</div>
        </div>

        <template v-if="sideTab === 'list'">
          <div class="side-stats">
            <div><b style="color: var(--success)">{{ stats.passed }}</b><span>已通过</span></div>
            <div><b style="color: var(--brand)">{{ stats.rejected }}</b><span>已拒绝</span></div>
            <div><b>{{ stats.pending }}</b><span>待质检</span></div>
          </div>
          <div class="side-filter">
            <div class="chips">
              <span :class="{ on: filter === 'all' }" @click="filter = 'all'">全部</span>
              <span :class="{ on: filter === 'pending' }" @click="filter = 'pending'">待质检</span>
              <span :class="{ on: filter === 'rejected' }" @click="filter = 'rejected'">已拒绝</span>
            </div>
            <select v-model="speakerFilter" class="select" style="width: 100%; margin-top: 6px">
              <option>全部说话人</option>
              <option v-for="sp in speakers" :key="sp">{{ sp }}</option>
            </select>
            <div class="flex gap8" style="margin-top: 6px">
              <button class="btn sm grow" @click="nextOf('pending')">下一个待质检</button>
              <button class="btn sm grow" @click="nextOf('rejected')">下一个被拒</button>
            </div>
          </div>
          <div class="side-list">
            <div
              v-for="s in list"
              :key="s.id"
              class="side-item-row"
              :class="{ active: s.id === selectedId }"
              @click="select(s.id)"
            >
              <div class="row-top">
                <span class="mono">#{{ s.idx }}</span>
                <span class="tag" :class="s.status === 'passed' ? 'green' : s.status === 'rejected' ? 'red' : 'orange'">
                  {{ s.status === 'passed' ? '已通过' : s.status === 'rejected' ? '已拒绝' : '待质检' }}
                </span>
              </div>
              <div class="row-meta">{{ s.speaker }} · {{ fmtTime(s.start) }}</div>
              <div class="row-text">{{ s.text }}</div>
              <div class="row-actions">
                <button class="btn sm" @click.stop="pass(s)">通过</button>
                <button class="btn sm danger" @click.stop="askReject(s)">拒绝</button>
              </div>
            </div>
          </div>
        </template>
        <div v-else-if="qcMode" class="rules-pane">
          <h4>千城转写规范</h4>
          <ol><li v-for="r in QIANCHENG_RULES" :key="r">{{ r }}</li></ol>
          <h4 style="margin-top: 14px">快捷键</h4>
          <ol><li>Tab：播放 / 暂停本段</li><li>Ctrl + Enter：通过并下一条（有拒绝的段时提交退回）</li></ol>
        </div>
        <div v-else class="rules-pane">
          <h4>质检判定口径（演示摘要）</h4>
          <ol>
            <li>拉框边界偏差超过 0.5 秒判为不合格。</li>
            <li>说话人角色标错、漏标均判为拒绝。</li>
            <li>转写文本漏字、错字超过 2 处判为拒绝。</li>
            <li>静音段、重叠区间按项目规则核对。</li>
            <li>拒绝时需选择无效原因，便于返修定位。</li>
          </ol>
        </div>
      </aside>
    </div>

    <div class="ed-foot">
      <div class="foot-head">
        <b>全部转写框（共 {{ task.segments.length }} 框）</b>
        <span class="muted">已通过 {{ stats.passed }} · 已拒绝 {{ stats.rejected }} · 待质检 {{ stats.pending }}</span>
        <div class="spacer"></div>
        <span class="muted">标注员 {{ task.assignee }}</span>
      </div>
      <div class="foot-scroll">
        <table class="table">
          <thead>
            <tr><th style="width: 64px">序号</th><th style="width: 110px">时间</th><th style="width: 74px">说话人</th><th style="width: 90px">状态</th><th>转写文本</th><th style="width: 100px">操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="s in task.segments" :key="s.id" :class="{ selected: s.id === selectedId }" @click="select(s.id)">
              <td class="mono">#{{ s.idx }}</td>
              <td class="mono muted">{{ fmtTime(s.start) }}</td>
              <td>{{ s.speaker }}</td>
              <td>
                <span class="tag" :class="s.status === 'passed' ? 'green' : s.status === 'rejected' ? 'red' : 'orange'">
                  {{ s.status === 'passed' ? '已通过' : s.status === 'rejected' ? '已拒绝' : '待质检' }}
                </span>
              </td>
              <td>{{ s.text }}</td>
              <td @click.stop>
                <button class="btn sm ghost" @click="pass(s)">✓</button>
                <button class="btn sm ghost" style="color: var(--brand)" @click="askReject(s)">✕</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <Modal v-if="rejectTarget" :title="`拒绝转写框 #${rejectTarget.idx}`" @close="rejectTarget = null">
      <div style="font-size: 12px; margin-bottom: 10px">
        <span class="muted">原文：</span>{{ rejectTarget.text }}
      </div>
      <label class="muted" style="font-size: 12px">拒绝原因</label>
      <select v-model="rejectReason" class="select" style="width: 100%; margin: 6px 0 12px">
        <option v-for="r in reasons" :key="r">{{ r }}</option>
      </select>
      <label class="muted" style="font-size: 12px">补充说明</label>
      <textarea v-model="rejectNote" class="textarea" rows="3" style="width: 100%; margin-top: 6px" placeholder="可选，填写具体问题描述"></textarea>
      <template #foot>
        <button class="btn" @click="rejectTarget = null">取消</button>
        <button class="btn primary" @click="confirmReject">确认拒绝</button>
      </template>
    </Modal>

    <Modal v-if="showAllReject" title="整体打回" @close="showAllReject = false">
      <p style="margin: 0 0 12px" class="muted">打回后任务回到标注员手里返修，标注页会显示这里填的原因和说明。</p>
      <label class="muted" style="font-size: 12px">打回原因</label>
      <select v-model="allRejectReason" class="select" style="width: 100%; margin-top: 6px">
        <option v-for="r in wholeReasons" :key="r">{{ r }}</option>
      </select>
      <label class="muted" style="font-size: 12px; display: block; margin-top: 12px">具体说明</label>
      <textarea v-model="allRejectNote" class="textarea" rows="3" style="width: 100%; margin-top: 6px" placeholder="选填，如：句尾应为问号；终点切掉了最后一个字"></textarea>
      <template #foot>
        <button class="btn" @click="showAllReject = false">取消</button>
        <button class="btn primary" @click="submitAllReject">确认打回</button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.editor { display: flex; flex-direction: column; height: 100%; background: #fff; }
.ed-head { height: 46px; flex: 0 0 46px; display: flex; align-items: center; gap: 10px; padding: 0 12px; border-bottom: 1px solid var(--line); }
.task-no { font-family: var(--mono); font-weight: 600; font-size: 14px; }
.ed-body { flex: 1; display: flex; min-height: 0; }
.ed-main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.transport { height: 40px; flex: 0 0 40px; display: flex; align-items: center; gap: 10px; padding: 0 12px; border-bottom: 1px solid var(--line); background: #fafbfc; }
.play { width: 28px; height: 28px; border-radius: 50%; border: none; background: var(--primary); color: #fff; cursor: pointer; font-size: 11px; }
.range { width: 140px; accent-color: var(--primary); }
.range.grow { flex: 1; }
.time { font-size: 12px; color: var(--ink-2); }
.qc-bar { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-top: 1px solid var(--line); background: #fafbfc; min-height: 56px; flex-wrap: wrap; }
.ref-block { margin: 8px 12px; }
.qc-text { max-width: 46%; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qc-text.big { max-width: none; flex: 1 1 100%; order: 5; font-size: 18px; line-height: 1.7; white-space: normal; padding: 6px 0; }
.banner { display: flex; align-items: center; gap: 12px; padding: 7px 12px; font-size: 13px; border-bottom: 1px solid #e5e7eb; }
.banner.invalid { background: #f5f5f5; color: #374151; }
.qc-checks { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin: 0 12px 8px; padding: 8px 12px; border-radius: 6px; background: #fff7ed; font-size: 13px; }
.qc-checks.ok { background: #f0fdf4; color: #15803d; }
.qc-checks .err { color: #cf1322; }
.qc-checks .warn { color: #ad6800; }
.ed-side { width: 288px; flex: 0 0 288px; border-left: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
.side-tabs { display: flex; border-bottom: 1px solid var(--line); }
.side-tabs > div { flex: 1; text-align: center; padding: 9px 0; font-size: 13px; cursor: pointer; color: var(--ink-2); border-bottom: 2px solid transparent; }
.side-tabs > div.on { color: var(--primary); border-bottom-color: var(--primary); font-weight: 500; }
.side-stats { display: flex; padding: 10px 12px; border-bottom: 1px solid #f2f3f5; }
.side-stats > div { flex: 1; text-align: center; }
.side-stats b { display: block; font-size: 17px; font-family: var(--mono); }
.side-stats span { font-size: 11px; color: var(--ink-3); }
.side-filter { padding: 10px 12px; border-bottom: 1px solid #f2f3f5; }
.chips { display: flex; gap: 4px; }
.chips span { padding: 3px 8px; border-radius: 10px; background: #f2f3f5; font-size: 12px; color: var(--ink-2); cursor: pointer; }
.chips span.on { background: var(--primary-weak); color: var(--primary); }
.side-list { flex: 1; overflow: auto; padding: 6px; }
.side-item-row { padding: 7px 8px; border-radius: var(--radius); cursor: pointer; border: 1px solid transparent; }
.side-item-row:hover { background: #fafbfc; }
.side-item-row.active { background: var(--primary-weak); border-color: var(--primary-border); }
.row-top { display: flex; justify-content: space-between; align-items: center; }
.row-top .mono { font-size: 12px; }
.row-meta { font-size: 11px; color: var(--ink-3); margin-top: 2px; }
.row-text { font-size: 12px; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-actions { display: flex; gap: 6px; margin-top: 6px; }
.rules-pane { padding: 14px; overflow: auto; font-size: 12px; line-height: 1.8; }
.rules-pane h4 { margin: 0 0 8px; font-size: 13px; }
.rules-pane ol { padding-left: 16px; margin: 0; color: var(--ink-2); }
.ed-foot { flex: 0 0 auto; border-top: 1px solid var(--line); }
.foot-head { display: flex; align-items: center; gap: 10px; padding: 8px 12px; font-size: 12px; }
.foot-scroll { max-height: 176px; overflow: auto; }
.foot-scroll thead th { position: sticky; top: 0; z-index: 1; }
</style>
