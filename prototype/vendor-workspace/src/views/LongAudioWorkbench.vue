<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { vendorApi } from '@/api/vendor'
import { toTask } from '@/api/sync'
import { toast } from '@/composables/toast'

const route = useRoute()
const router = useRouter()
const pid = computed(() => Number(route.params.pid))
const mine = ref<any[]>([])
const pool = ref<any[]>([])
const loading = ref(false)

async function refresh() {
  loading.value = true
  try {
    const [a, b] = await Promise.all([
      vendorApi.projectTasks(pid.value, 'mine'),
      vendorApi.projectTasks(pid.value, 'pool')
    ])
    // 只列还在我手上要做的；退回返修的排前面
    mine.value = a.tasks.map(toTask)
      .filter((t) => ['pending', 'annotating'].includes(t.statusKey || ''))
      .sort((x, y) => Number(y.status === '已退回') - Number(x.status === '已退回'))
    pool.value = b.tasks.map(toTask)
  } catch (e) {
    toast((e as Error).message || '任务加载失败', 'err')
  } finally {
    loading.value = false
  }
}

async function claim(tid: number) {
  try {
    await vendorApi.claim(tid)
    toast('任务已领取', 'ok')
    await refresh()
    open(tid)
  } catch (e) {
    toast((e as Error).message || '领取失败', 'err')
  }
}

async function claimFirst() {
  if (!pool.value.length) {
    toast('当前没有可领取任务', 'info')
    return
  }
  await claim(pool.value[0].id)
}

function open(tid: number) {
  router.push(`/vendor/project/${pid.value}/long-audio/annotate/${tid}`)
}

onMounted(refresh)
</script>

<template>
  <div class="page wb">
    <div class="page-head">
      <h1><Icon name="wave" :size="22" color="#3b82f6" />长音频拉框标注</h1>
      <span class="sub">任务领取后归属于你，关闭页面不会释放；编辑停手 2 秒自动保存，离开页面前也会保存，下次进入可继续。提交后自动打开下一条。</span>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="refresh"><Icon name="refresh" :size="13" />刷新</button>
        <button class="btn primary" @click="claimFirst"><Icon name="download" :size="13" color="#fff" />领取任务</button>
      </div>
    </div>

    <div class="wb-title">我标注中的任务 <span class="wb-count">{{ mine.length }}</span></div>
    <div v-if="!mine.length" class="wb-dash">暂无进行中的标注任务</div>
    <div v-else class="wb-list">
      <div v-for="t in mine" :key="t.id" class="wb-row" @click="open(t.id)">
        <span class="mono">#{{ t.id }}</span>
        <span class="wb-name">{{ t.name || '未命名任务' }}</span>
        <span v-if="t.status === '已退回'" class="tag red">已退回</span>
        <span v-else class="tag blue">标注中</span>
        <span class="muted">{{ t.updatedAt || '' }}</span>
        <span class="wb-go">继续标注 →</span>
      </div>
    </div>

    <div class="wb-title">待领取任务池 <span class="wb-count">{{ pool.length }}</span></div>
    <div v-if="!pool.length" class="wb-dash">暂无可领取任务</div>
    <div v-else class="wb-list">
      <div v-for="t in pool" :key="t.id" class="wb-row">
        <span class="mono">#{{ t.id }}</span>
        <span class="wb-name">{{ t.name || '未命名任务' }}</span>
        <span class="tag gray">待领取</span>
        <span class="muted">{{ t.updatedAt || '' }}</span>
        <button class="btn sm primary" @click.stop="claim(t.id)">领取</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page { max-width: 960px; margin: 0 auto; }
.page-head { margin: 0 0 24px; padding: 0; background: transparent; border-bottom: none; position: relative; display: block; }
.page-head h1 { display: flex; align-items: center; gap: 8px; width: auto; font-size: 20px; }
.page-head .sub { display: block; font-size: 12px; margin-top: 4px; }
.page-head .head-actions { position: absolute; right: 0; top: 0; display: flex; gap: 8px; }
.page-head .head-actions .btn { height: 28px; padding: 0 10px; border-radius: 4.8px; font-size: 12.8px; }
.wb-title { font-size: 14px; font-weight: 600; color: #111827; margin: 0 0 12px; }
.wb-title + .wb-dash { margin-bottom: 24px; }
.wb-count { font-size: 12px; font-weight: 400; color: #6b7280; margin-left: 4px; }
.wb-dash {
  height: 70px; display: grid; place-items: center; padding: 24px; border: 1px dashed #e5e7eb; border-radius: 6px;
  background: transparent; font-size: 14px; color: #6b7280; margin-bottom: 24px;
}
.wb-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 24px; }
.wb-row {
  display: flex; align-items: center; gap: 12px; height: 52px; padding: 0 14px; background: #fff;
  border: 1px solid #e5e7eb; border-radius: 6px; font-size: 13px; cursor: pointer;
}
.wb-row:hover { border-color: var(--primary); }
.wb-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-go { color: var(--primary); font-size: 12px; }
</style>
