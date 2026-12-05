<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { db, projectById } from '@/api/state'
import { loadProjectTasks } from '@/api/sync'
import { useSession } from '@/stores/session'
import { toast } from '@/composables/toast'
import Icon from '@/components/Icon.vue'
import ShiyinImportModal from '@/components/ShiyinImportModal.vue'

const route = useRoute()
const router = useRouter()
const session = useSession()
const pid = computed(() => Number(route.params.pid || 0))
const project = computed(() => projectById(pid.value))
const scope = ref<'all' | 'mine'>('all')
const q = ref('')
const from = ref('')
const to = ref('')
const page = ref(1)
const showShiyin = ref(false)

function mmss(sec: number) {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}m ${String(s).padStart(2, '0')}s`
}

function displayName(t: any) {
  if (t.name) return t.name
  if (t.mediaUrl) return decodeURIComponent(String(t.mediaUrl).split('/').pop() || '')
  return `任务_${t.id}.jsonl`
}

const rows = computed(() =>
  db.tasks
    .filter((t) => t.projectId === pid.value)
    .filter((t) => (scope.value === 'mine' ? t.assignee === session.user.name : true))
    .filter((t) => (q.value ? String(t.externalId || t.id).includes(q.value.trim()) : true))
    .filter((t) => (from.value ? (t.updatedAt || '').slice(0, 10) >= from.value : true))
    .filter((t) => (to.value ? (t.updatedAt || '').slice(0, 10) <= to.value : true))
    .slice()
    .sort((a, b) => b.id - a.id)
    .slice(0, 20)
    .map((t) => ({
      id: t.externalId || t.id,
      name: displayName(t),
      uploader: t.assignee || '—',
      duration: mmss(t.duration),
      device: t.recordingDevice || '',
      gender: t.speakerGender || '',
      age: t.speakerAge || '',
      city: t.speakerCity || '',
      topic: t.topic || '',
      scene: t.scene || '',
      slices: Math.max(1, Math.round((t.progress || 0) / 20)),
      uploadedAt: t.updatedAt || t.submittedAt || '—'
    }))
)

onMounted(async () => {
  try {
    await loadProjectTasks(pid.value)
  } catch (e) {
    toast((e as Error).message || '标注数据加载失败', 'err')
  }
})

function fill() {
  toast('录音属性由标注任务元数据提供，暂不支持在此修改', 'info')
}

function exportCsv() {
  const head = ['ID', '录音名称', '上传人', '时长', '切片数', '上传时间']
  const lines = rows.value.map((r) => [r.id, r.name, r.uploader, r.duration, r.slices, r.uploadedAt])
  const csv = [head, ...lines]
    .map((cols) => cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
    .join('\n')
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `标注数据_${pid.value}_${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(url)
  toast('已导出 CSV', 'ok')
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>{{ project?.name || '项目' }} · 标注数据管理</h1>
      <span class="sub">管理标注数据文件的上传、VAD 切片与质量检测</span>
      <div class="head-actions">
        <button class="btn" @click="router.push(`/vendor/project/${pid}`)">返回</button>
        <button class="btn" @click="showShiyin = true">导入拾音语音包</button>
        <button class="btn primary upload-btn" @click="router.push(`/vendor/project/${pid}/recordings/folder-upload`)">
          上传录音<Icon name="chevronDown" :size="12" color="#fff" />
        </button>
      </div>
    </div>

    <div class="page-body">
    <div class="tab-row">
      <div class="pill-tabs">
        <button class="pill-tab" :class="{ on: scope === 'all' }" @click="scope = 'all'">全部录音</button>
        <button class="pill-tab" :class="{ on: scope === 'mine' }" @click="scope = 'mine'">我的录音</button>
      </div>
      <div class="spacer"></div>
    </div>

    <div class="filter-row">
      <span class="fl">上传时间</span>
      <input v-model="from" type="date" class="input date" />
      <span class="tilde">~</span>
      <input v-model="to" type="date" class="input date" />
      <button class="btn" @click="page = 1">筛选</button>
      <div class="search">
        <Icon name="search" :size="14" color="#9ca3af" />
        <input v-model="q" placeholder="搜索录音 ID" />
      </div>
      <button class="btn" @click="page = 1">搜索</button>
      <div class="spacer"></div>
      <button class="text-btn" @click="exportCsv">
        <Icon name="download" :size="14" />导出CSV
      </button>
    </div>

    <div class="panel table-card">
      <div class="table-scroll">
        <table class="r-table">
          <thead>
            <tr>
              <th style="width: 240px">ID</th>
              <th style="width: 76px">播放</th>
              <th style="width: 260px">录音名称</th>
              <th style="width: 140px">上传人</th>
              <th style="width: 90px">原始时长</th>
              <th style="width: 96px">录音设备</th>
              <th style="width: 100px">说话人性别</th>
              <th style="width: 100px">说话人年龄</th>
              <th style="width: 100px">说话人城市</th>
              <th style="width: 80px">话题</th>
              <th style="width: 80px">场景</th>
              <th style="width: 80px">切片状态</th>
              <th style="width: 64px">切片数</th>
              <th style="width: 80px">切片时长</th>
              <th style="width: 64px">语言</th>
              <th style="width: 100px">方言</th>
              <th style="width: 170px">上传时间</th>
              <th style="width: 82px">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.id">
              <td class="id-cell" :title="String(r.id)">{{ r.id }}</td>
              <td>
                <button class="play-link" @click="toast('试听（演示）', 'info')">
                  <Icon name="play" :size="13" />预览
                </button>
              </td>
              <td class="name-cell" :title="r.name">{{ r.name }}</td>
              <td class="uploader-cell" :title="r.uploader">{{ r.uploader }}</td>
              <td>{{ r.duration }}</td>
              <td :title="r.device"><span v-if="r.device">{{ r.device }}</span><button v-else class="fill-btn" @click="fill"><Icon name="plus" :size="10" color="#6b7280" />填写</button></td>
              <td :title="r.gender"><span v-if="r.gender">{{ r.gender }}</span><button v-else class="fill-btn" @click="fill"><Icon name="plus" :size="10" color="#6b7280" />填写</button></td>
              <td :title="r.age"><span v-if="r.age">{{ r.age }}</span><button v-else class="fill-btn" @click="fill"><Icon name="plus" :size="10" color="#6b7280" />填写</button></td>
              <td :title="r.city"><span v-if="r.city">{{ r.city }}</span><button v-else class="fill-btn" @click="fill"><Icon name="plus" :size="10" color="#6b7280" />填写</button></td>
              <td :title="r.topic"><span v-if="r.topic">{{ r.topic }}</span><button v-else class="fill-btn" @click="fill"><Icon name="plus" :size="10" color="#6b7280" />填写</button></td>
              <td :title="r.scene"><span v-if="r.scene">{{ r.scene }}</span><button v-else class="fill-btn" @click="fill"><Icon name="plus" :size="10" color="#6b7280" />填写</button></td>
              <td>
                <span class="done-state"><Icon name="checkCircle" :size="12" color="#10b981" />已完成</span>
              </td>
              <td>{{ r.slices }}</td>
              <td>{{ r.duration }}</td>
              <td>中文</td>
              <td :title="project?.lang || '—'">{{ project?.lang || '—' }}</td>
              <td class="muted">{{ r.uploadedAt }}</td>
              <td><button class="invalid-btn" @click="toast('已标记无效（演示）', 'info')">无效</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
      <div class="pager">
        <span class="muted">共 {{ rows.length }} 条</span>
        <div class="page-size">
          <select><option>20 条/页</option></select>
          <Icon name="caretUpDown" :size="12" color="#9ca3af" />
        </div>
        <button class="page-btn" :disabled="page <= 1" @click="page--">上一页</button>
        <span class="muted">第 {{ page }} / 1 页</span>
        <button class="page-btn" disabled>下一页</button>
      </div>
    </div>
    <ShiyinImportModal v-if="showShiyin" :pid="pid" @close="showShiyin = false" @done="loadProjectTasks(pid)" />
  </div>
</template>

<style scoped>
.head-actions { display: flex; gap: 8px; }
.upload-btn { gap: 6px; }
.page-body { padding: 8px 8px 0; }
.tab-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.pill-tabs { display: flex; align-items: center; gap: 2px; padding: 4px; background: #f2f3f5; border-radius: 8px; }
.pill-tab {
  height: 28px; padding: 0 10px; border: none; border-radius: 6px; background: transparent;
  color: var(--ink-3); font-size: 12.8px; font-family: inherit; cursor: pointer;
}
.pill-tab.on { background: #fff; color: var(--ink-1); font-weight: 500; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
.text-btn {
  display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 6px;
  border: none; background: transparent; color: var(--ink-3); font-size: 13px;
  font-family: inherit; cursor: pointer; border-radius: 5px;
}
.text-btn:hover { background: #f3f4f6; color: var(--ink-1); }
.filter-row { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; }
.fl { font-size: 12px; color: var(--ink-2); }
.tilde { color: var(--ink-3); font-size: 13px; }
.date { width: 132px; height: 32px; }
.date::-webkit-calendar-picker-indicator { opacity: .45; }
.search {
  display: flex; align-items: center; gap: 8px; width: 280px; height: 32px; padding: 0 10px;
  border: 1px solid var(--line); border-radius: 6px; background: #fff;
}
.search input { flex: 1; min-width: 0; border: none; outline: none; font-size: 13px; font-family: inherit; background: transparent; }
.spacer { flex: 1; }
.table-card { padding: 0; overflow: hidden; border-radius: 8px; }
.table-scroll { overflow-x: auto; scrollbar-width: thin; }
.r-table { width: 2002px; min-width: 2002px; border-collapse: collapse; table-layout: fixed; }
.r-table th {
  height: 40px; padding: 0 8px; background: #f8fafc; text-align: left; white-space: nowrap;
  font-size: 12px; font-weight: 500; color: var(--ink-3);
  overflow: hidden; text-overflow: ellipsis;
}
.r-table td {
  height: 45px; padding: 0 8px; font-size: 12px; color: var(--ink-2);
  border-top: 1px solid #f1f5f9; white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis;
}
.r-table th:first-child, .r-table td:first-child { padding-left: 8px; }
.id-cell { font-family: var(--mono); font-size: 11px; }
.name-cell, .uploader-cell { overflow: hidden; text-overflow: ellipsis; }
.play-link {
  display: inline-flex; align-items: center; gap: 4px; border: none; background: transparent;
  color: var(--primary); font-size: 12px; font-family: inherit; cursor: pointer; padding: 0;
}
.fill-cell { padding: 0 4px; }
.fill-btn {
  display: inline-flex; align-items: center; gap: 2px; height: 24px; padding: 0 6px;
  border: 1px solid var(--line); border-radius: 6px; background: #fff; color: var(--ink-3);
  font-size: 12px; font-family: inherit; cursor: pointer;
}
.done-state { display: inline-flex; align-items: center; gap: 3px; color: #10b981; font-size: 12px; }
.invalid-btn { border: none; background: transparent; color: #ef4444; font-size: 12px; font-family: inherit; cursor: pointer; padding: 0; }
.pager { display: flex; align-items: center; justify-content: center; gap: 12px; padding: 16px 0 0; font-size: 12px; }
.page-size {
  position: relative; display: flex; align-items: center; width: 90px; height: 28px; padding: 0 22px 0 8px;
  border: 1px solid var(--line); border-radius: 6px; background: #fff;
}
.page-size select { flex: 1; border: none; outline: none; background: transparent; appearance: none; font-size: 12px; font-family: inherit; }
.page-size > svg { position: absolute; right: 6px; }
.page-btn { border: none; background: transparent; color: var(--ink-3); font-size: 12px; font-family: inherit; cursor: pointer; padding: 0; }
.page-btn:disabled { color: #d1d5db; cursor: not-allowed; }
</style>
