<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import Modal from '@/components/Modal.vue'
import { vendorApi, type QianchengExport, type QianchengOptions, type QianchengPreview } from '@/api/vendor'
import { toast } from '@/composables/toast'

const props = defineProps<{ pid: number }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const SUPPLIER_KEY = 'qiancheng.supplier'

function beijingToday() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  return d.toISOString().slice(0, 10).replace(/-/g, '')
}

const opts = reactive<QianchengOptions>({
  supplier: localStorage.getItem(SUPPLIER_KEY) || '',
  phase: '试录',
  dsDate: beijingToday(),
  metaSuffix: '',
  wavDialectPrefix: false,
  speakerIdUpper: true,
  noisyLabel: '有噪音',
  speakerSheet: true
})

const preview = ref<QianchengPreview | null>(null)
const previewing = ref(false)
const showSample = ref(false)
const history = ref<QianchengExport[]>([])
const stats = ref({ pending: 0, delivered: 0, deliveredVoiceSec: 0 })
const running = ref<{ jobId: number; progress: number; message: string } | null>(null)
let timer: number | undefined

const dur = (sec: number) => (sec < 3600 ? `${(sec / 60).toFixed(1)} 分钟` : `${(sec / 3600).toFixed(2)} 小时`)
const statusLabel: Record<string, string> = { building: '生成中', done: '已生成', failed: '失败', voided: '已作废' }

async function loadHistory() {
  try {
    const r = await vendorApi.qianchengExports(props.pid)
    history.value = r.exports
    stats.value = { pending: r.pending, delivered: r.delivered, deliveredVoiceSec: r.deliveredVoiceSec }
  } catch (e) {
    toast((e as Error).message || '交付记录加载失败', 'err')
  }
}

async function doPreview() {
  previewing.value = true
  try {
    preview.value = await vendorApi.qianchengPreview(props.pid, { ...opts })
    localStorage.setItem(SUPPLIER_KEY, opts.supplier)
  } catch (e) {
    toast((e as Error).message || '预览失败', 'err')
  } finally {
    previewing.value = false
  }
}

async function start() {
  if (!preview.value) await doPreview()
  if (!preview.value || !preview.value.totals.audio) return toast('没有可交付的录音', 'err')
  try {
    const r = await vendorApi.qianchengStart(props.pid, { ...opts })
    running.value = { jobId: r.jobId, progress: 0, message: '排队中' }
    poll()
  } catch (e) {
    toast((e as Error).message || '导出失败', 'err')
  }
}

function poll() {
  window.clearTimeout(timer)
  timer = window.setTimeout(async () => {
    if (!running.value) return
    try {
      const j = await vendorApi.job(running.value.jobId)
      running.value = { jobId: j.id, progress: j.progress, message: j.message }
      if (j.status === 'done') {
        running.value = null
        toast('交付包已生成', 'ok')
        preview.value = null
        await loadHistory()
        return
      }
      if (j.status === 'failed' || j.status === 'canceled') {
        running.value = null
        toast(j.error || '生成失败', 'err')
        await loadHistory()
        return
      }
    } catch {
      /* 网络抖动继续轮询 */
    }
    poll()
  }, 1000)
}

async function voidExport(e: QianchengExport) {
  if (!window.confirm(`作废第 ${e.id} 号交付包？包里 ${e.count} 条录音会回到待交付，压缩包文件会删除。`)) return
  try {
    const r = await vendorApi.qianchengVoid(props.pid, e.id)
    toast(`已作废，释放 ${r.released} 条`, 'ok')
    preview.value = null
    await loadHistory()
  } catch (err) {
    toast((err as Error).message || '作废失败', 'err')
  }
}

onMounted(loadHistory)
onBeforeUnmount(() => window.clearTimeout(timer))
</script>

<template>
  <Modal title="导出千城交付包" wide @close="emit('close')">
    <p class="hint">
      按《千城方言数据交付格式》打包本项目<b>质检通过、已验收</b>且还没交付过的录音，文字和起止用标注后的最终结果。
      当前待交付 <b>{{ stats.pending }}</b> 条，已交付 <b>{{ stats.delivered }}</b> 条（{{ dur(stats.deliveredVoiceSec) }}）。
    </p>

    <div class="grid">
      <div class="f">
        <label>供应商名称 <span class="req">*</span></label>
        <input v-model.trim="opts.supplier" class="input" placeholder="小写字母/数字，如 chunke" />
      </div>
      <div class="f">
        <label>阶段</label>
        <select v-model="opts.phase" class="input">
          <option value="试录">试录</option>
          <option value="正式">正式</option>
        </select>
      </div>
      <div class="f">
        <label>交付日期（ds_）</label>
        <input v-model.trim="opts.dsDate" class="input" placeholder="YYYYMMDD" />
      </div>
      <div class="f">
        <label>metadata 文件名后缀</label>
        <input v-model.trim="opts.metaSuffix" class="input" placeholder="一般留空" />
      </div>
      <div class="f">
        <label>有噪音时写作</label>
        <input v-model.trim="opts.noisyLabel" class="input" />
      </div>
      <div class="f checks">
        <label><input v-model="opts.speakerIdUpper" type="checkbox" /> 发音人编号大写（SPK001）</label>
        <label><input v-model="opts.wavDialectPrefix" type="checkbox" /> wav 文件名加方言拼音前缀</label>
        <label><input v-model="opts.speakerSheet" type="checkbox" /> 附发音人信息表</label>
      </div>
    </div>

    <div v-if="preview" class="preview">
      <div class="totals">
        可交付 <b>{{ preview.totals.audio }}</b> 条 · 有效时长 <b>{{ dur(preview.totals.voiceSec) }}</b> ·
        剔除 <b :class="{ bad: preview.totals.excluded }">{{ preview.totals.excluded }}</b> 条
        <span class="root">{{ preview.root }}/</span>
      </div>
      <table v-if="preview.counties.length" class="t">
        <thead><tr><th>区县</th><th>目录</th><th>条数</th><th>有效时长</th><th>发音人</th></tr></thead>
        <tbody>
          <tr v-for="c in preview.counties" :key="c.dir">
            <td>{{ c.name }}</td><td class="mono">{{ c.dir }}</td><td>{{ c.audio }}</td>
            <td>{{ (c.voiceSec / 60).toFixed(1) }} 分钟</td><td>{{ c.speakers }}</td>
          </tr>
        </tbody>
      </table>
      <details v-if="preview.excluded.length" class="excl" open>
        <summary>剔除明细（修改标注后重新预览即可入包）</summary>
        <ul>
          <li v-for="x in preview.excluded" :key="x.taskId">
            <span class="mono">#{{ x.taskId }}</span> {{ x.label }}：<span class="bad">{{ x.reasons.join('；') }}</span>
          </li>
        </ul>
      </details>
      <button v-if="preview.sample" class="text-btn" @click="showSample = !showSample">
        {{ showSample ? '收起' : '查看' }} metadata 样例
      </button>
      <pre v-if="showSample && preview.sample" class="sample">{{ JSON.stringify(preview.sample, null, 2) }}</pre>
    </div>

    <div v-if="running" class="progress">
      <div class="bar"><div :style="{ width: running.progress + '%' }"></div></div>
      <span>{{ running.message || '生成中' }} {{ running.progress }}%</span>
    </div>

    <h4 class="sub">交付记录</h4>
    <table v-if="history.length" class="t">
      <thead><tr><th>编号</th><th>阶段 / 日期</th><th>条数</th><th>有效时长</th><th>状态</th><th>生成时间</th><th></th></tr></thead>
      <tbody>
        <tr v-for="e in history" :key="e.id" :class="{ dim: e.status === 'voided' }">
          <td>#{{ e.id }}</td>
          <td>{{ e.options.supplier }} · {{ e.options.phase }} · ds_{{ e.options.dsDate }}</td>
          <td>{{ e.count }}</td>
          <td>{{ dur(e.voiceSec) }}</td>
          <td :title="e.error">{{ statusLabel[e.status] || e.status }}</td>
          <td>{{ e.createdAt }} {{ e.createdBy }}</td>
          <td class="ops">
            <a v-if="e.downloadable" class="text-btn" :href="vendorApi.qianchengDownloadUrl(pid, e.id)">下载</a>
            <button v-if="e.status === 'done'" class="text-btn danger" @click="voidExport(e)">作废</button>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty">还没有交付记录</div>

    <template #foot>
      <button class="btn" @click="emit('close')">关闭</button>
      <button class="btn" :disabled="previewing || !!running" @click="doPreview">{{ previewing ? '检查中…' : '预览' }}</button>
      <button class="btn primary" :disabled="!!running || !opts.supplier" @click="start">生成交付包</button>
    </template>
  </Modal>
</template>

<style scoped>
.hint { font-size: 12px; color: var(--ink-3); line-height: 1.7; margin: 0 0 12px; }
.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0 16px; }
.f { margin-bottom: 12px; }
.f label { display: block; font-size: 12px; color: var(--ink-3); margin-bottom: 4px; }
.f .input { width: 100%; }
.f.checks { grid-column: span 3; display: flex; gap: 20px; }
.f.checks label { display: inline-flex; align-items: center; gap: 4px; color: var(--ink-2, #404040); margin: 0; }
.req, .bad { color: var(--danger); }
.preview { border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; margin-bottom: 12px; }
.totals { font-size: 13px; margin-bottom: 8px; }
.root { margin-left: 8px; color: var(--ink-3); font-family: ui-monospace, monospace; font-size: 12px; }
.t { width: 100%; border-collapse: collapse; font-size: 12px; }
.t th, .t td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #f0f0f0; }
.t th { color: var(--ink-3); font-weight: 500; background: #fafafa; }
.t tr.dim td { color: #9ca3af; }
.mono { font-family: ui-monospace, monospace; }
.excl { margin: 8px 0; font-size: 12px; }
.excl ul { max-height: 180px; overflow: auto; margin: 6px 0 0; padding-left: 18px; }
.sample { background: #f6f8fa; font-size: 11px; padding: 8px; border-radius: 6px; max-height: 260px; overflow: auto; }
.progress { display: flex; align-items: center; gap: 10px; font-size: 12px; margin-bottom: 12px; }
.bar { flex: 1; height: 6px; background: #eef0f3; border-radius: 3px; overflow: hidden; }
.bar div { height: 100%; background: var(--brand, #2563eb); transition: width .3s; }
.sub { font-size: 13px; margin: 8px 0; }
.ops { white-space: nowrap; }
.ops .text-btn { margin-right: 8px; }
.danger { color: var(--danger); }
.empty { font-size: 12px; color: var(--ink-3); padding: 8px 0; }
</style>
