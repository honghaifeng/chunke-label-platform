<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { toast } from '@/composables/toast'
import { vendorApi } from '@/api/vendor'

const tab = ref<'work' | 'stats' | 'accept'>('work')
const previewFirst = ref(true)
const items = ref<any[]>([])
const stats = ref<any>({ total: 0, reviewed: 0, pending: 0 })
const current = ref<any>(null)
const loading = ref(false)

async function load() {
  loading.value = true
  try {
    const data = await vendorApi.scriptReviews()
    items.value = data.items
    stats.value = data.stats
    if (!current.value || current.value.result) {
      current.value = data.items.find((i: any) => !i.result) || null
    }
  } catch (e: any) {
    toast(e?.message || '台本加载失败', 'err')
  } finally {
    loading.value = false
  }
}
async function assign() {
  try {
    const res = await vendorApi.assignScript()
    if (!res.script) {
      current.value = null
      return toast('暂无待评审台本', 'info')
    }
    current.value = res.script
    tab.value = 'work'
    toast(`已分配台本：${res.script.name}`, 'ok')
  } catch (e: any) {
    toast(e?.message || '分配失败', 'err')
  }
}
async function decide(result: 'approved' | 'rejected') {
  if (!current.value) return toast('请先领取台本', 'err')
  try {
    await vendorApi.decideScript(current.value.id, result, '')
    toast(result === 'approved' ? '已通过' : '已驳回', 'ok')
    current.value = null
    await load()
  } catch (e: any) {
    toast(e?.message || '提交失败', 'err')
  }
}
onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>台本评审</h1>
      <span class="sub">系统会为你自动分配一篇台本，完成后自动继续下一篇</span>
    </div>

    <div class="panel">
      <div class="seg tabs-pad">
        <button :class="{ on: tab === 'work' }" @click="tab = 'work'">审核工作台</button>
        <button :class="{ on: tab === 'stats' }" @click="tab = 'stats'">审核统计</button>
        <button :class="{ on: tab === 'accept' }" @click="tab = 'accept'">台本验收</button>
      </div>

      <div class="body">
        <div class="notice">
          <span class="notice-ico">
            <svg viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.3" /><path d="M8 4.6v4.2M8 11.1v.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>
          </span>
          需在对应项目中具备标注员身份，并配置该项目的语种。
        </div>

        <template v-if="tab === 'work'">
          <div v-if="current" class="script-card">
            <h3>{{ current.name }}</h3>
            <p class="meta">{{ current.modality || '通用' }} · {{ current.content ? '已上传内容' : '暂无正文' }}</p>
            <pre class="content">{{ current.content || '暂无台本正文' }}</pre>
            <div class="actions">
              <button class="btn" @click="decide('rejected')">驳回</button>
              <button class="btn primary" @click="decide('approved')">通过</button>
            </div>
          </div>
          <div v-else class="empty">暂无待评审台本，点击「开始评审」领取。</div>
          <div class="actions" style="margin-top: 14px">
            <button class="btn" @click="tab = 'stats'">查看评审统计</button>
            <button class="btn primary" @click="assign">开始评审</button>
            <button class="btn" @click="tab = 'accept'">我的评审记录</button>
          </div>
          <label class="chk">
            <input v-model="previewFirst" type="checkbox" />
            <span>提交前预览确认</span>
          </label>
        </template>

        <template v-else-if="tab === 'stats'">
          <div class="stat-grid">
            <div class="stat"><span>台本总数</span><b>{{ stats.total }}</b></div>
            <div class="stat"><span>已评审</span><b>{{ stats.reviewed }}</b></div>
            <div class="stat"><span>待评审</span><b>{{ stats.pending }}</b></div>
          </div>
        </template>

        <template v-else>
          <div v-if="items.length" class="list">
            <div v-for="i in items" :key="i.id" class="row">
              <span class="name">{{ i.name }}</span>
              <span class="muted">{{ i.modality || '通用' }}</span>
              <span class="tag" :class="i.result === 'approved' ? 'green' : i.result === 'rejected' ? 'red' : 'gray'">
                {{ i.result === 'approved' ? '已通过' : i.result === 'rejected' ? '已驳回' : '待评审' }}
              </span>
            </div>
          </div>
          <div v-else class="empty">暂无台本数据。</div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tabs-pad { margin: 14px 16px 0; }
.body { padding: 20px; }
.notice {
  display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 6px;
  background: #f7f8fa; color: var(--ink-2); font-size: 12px; margin-bottom: 18px;
}
.notice-ico { color: var(--ink-3); display: grid; place-items: center; }
.actions { display: flex; gap: 8px; margin-bottom: 14px; }
.chk { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-2); cursor: pointer; }
.chk input { accent-color: var(--primary); }
.script-card { border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin-bottom: 8px; }
.script-card h3 { margin: 0 0 4px; font-size: 15px; }
.script-card .meta { margin: 0 0 10px; font-size: 12px; color: var(--ink-3); }
.script-card .content { white-space: pre-wrap; font-family: inherit; font-size: 13px; color: var(--ink-2); background: #f9fafb; padding: 12px; border-radius: 6px; margin: 0 0 14px; max-height: 320px; overflow: auto; }
.stat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.stat { background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 16px; display: flex; flex-direction: column; gap: 8px; }
.stat span { font-size: 12px; color: var(--ink-3); }
.stat b { font-size: 22px; color: var(--ink-1); }
.list { display: flex; flex-direction: column; gap: 8px; }
.row { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; }
.row .name { font-size: 13px; color: var(--ink-1); flex: 1; }
.muted { color: var(--ink-3); font-size: 12px; }
.tag.green { color: #059669; background: #ecfdf5; padding: 2px 8px; border-radius: 10px; font-size: 12px; }
.tag.red { color: #dc2626; background: #fef2f2; padding: 2px 8px; border-radius: 10px; font-size: 12px; }
.tag.gray { color: #6b7280; background: #f3f4f6; padding: 2px 8px; border-radius: 10px; font-size: 12px; }
.empty { padding: 40px; text-align: center; color: var(--ink-3); font-size: 13px; border: 1px dashed var(--line); border-radius: 8px; }
</style>
