<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import Modal from '@/components/Modal.vue'
import { toast } from '@/composables/toast'
import { db } from '@/api/state'
import { vendorApi } from '@/api/vendor'
import { loadProjects } from '@/api/sync'

const pid = ref<number>(0)
const exam = ref<any>(null)
const started = ref(false)
const finished = ref(false)
const answers = ref<Record<number, number>>({})
const result = ref<any>(null)
const loading = ref(false)

const paper = computed(() => exam.value?.papers?.[0] || null)
const questions = computed<any[]>(() => paper.value?.questions || [])
const passScore = computed(() => paper.value?.passScore || 60)
const score = computed(() => result.value?.score ?? 0)
const passed = computed(() => Boolean(result.value?.passed))

async function load() {
  if (!pid.value) return
  loading.value = true
  try {
    exam.value = await vendorApi.exam(pid.value)
    const latest = exam.value?.latest
    if (latest) {
      finished.value = true
      result.value = { score: latest.score, passed: latest.passed }
    } else {
      finished.value = false
      result.value = null
    }
    answers.value = {}
  } catch (e: any) {
    toast(e?.message || '考试加载失败', 'err')
  } finally {
    loading.value = false
  }
}
onMounted(async () => {
  try {
    await loadProjects()
  } catch { /* 保留现有列表 */ }
  if (!pid.value || !db.projects.some((p) => p.id === pid.value)) {
    pid.value = db.projects[0]?.id || 0
  }
  await load()
})
watch(pid, load)

function start() {
  if (!paper.value) return toast('当前项目暂无试卷', 'err')
  started.value = true
}

async function submit() {
  if (Object.keys(answers.value).length < questions.value.length) {
    toast('请完成全部题目', 'err')
    return
  }
  try {
    const res = await vendorApi.submitExam(pid.value, {
      paperId: paper.value.id,
      answers: questions.value.map((_, i) => answers.value[i])
    })
    result.value = res
    finished.value = true
    started.value = false
    toast(res.passed ? `考试通过，得分 ${res.score}` : `未通过，得分 ${res.score}`, res.passed ? 'ok' : 'err')
  } catch (e: any) {
    toast(e?.message || '提交失败', 'err')
  }
}
</script>

<template>
  <div class="page" style="max-width: 760px">
    <div class="page-head">
      <h1>入职考试</h1>
      <span class="sub">未通过考试时仅可查看项目列表</span>
      <div class="spacer"></div>
      <select v-model.number="pid" class="select" style="width: 220px; height: 32px">
        <option v-if="!db.projects.length" :value="0" disabled>暂无项目</option>
        <option v-for="p in db.projects" :key="p.id" :value="p.id">{{ p.name }}</option>
      </select>
      <span class="tag" :class="finished && passed ? 'green' : finished ? 'red' : 'orange'">
        {{ finished ? (passed ? '已通过' : '未通过') : '未开始' }}
      </span>
    </div>

    <div class="panel">
      <div class="panel-body">
        <h3 style="margin: 0 0 10px; font-size: 14px">考试说明</h3>
        <ul class="rules">
          <li>共 {{ questions.length }} 道题，达到 {{ passScore }} 分视为通过。</li>
          <li>考试内容覆盖拉框边界、静音段处理与质检拒绝规范。</li>
          <li>通过后可进入项目工作台领取任务。</li>
        </ul>
        <div v-if="finished" class="result" :class="{ ok: passed }">
          本次得分 <b>{{ score }}</b> · {{ passed ? '已解锁任务领取权限' : '请重新参加考试' }}
        </div>
        <button class="btn primary" :disabled="!paper || loading" @click="start">{{ finished ? '重新考试' : '开始考试' }}</button>
      </div>
    </div>

    <Modal v-if="started" title="入职考试" wide @close="started = false">
      <div v-for="(q, i) in questions" :key="i" class="q">
        <div class="q-title">{{ i + 1 }}. {{ q.q }}</div>
        <label v-for="(o, j) in q.options" :key="j" class="opt">
          <input v-model="answers[i]" type="radio" :value="j" />
          <span>{{ o }}</span>
        </label>
      </div>
      <template #foot>
        <button class="btn" @click="started = false">稍后再考</button>
        <button class="btn primary" @click="submit">提交试卷</button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.rules { color: var(--ink-2); font-size: 13px; line-height: 2; padding-left: 18px; margin: 0 0 16px; }
.result { background: #fff4e6; color: #d96b00; padding: 10px 12px; border-radius: var(--radius); margin-bottom: 14px; font-size: 13px; }
.result.ok { background: #e8f8f2; color: var(--success); }
.q { margin-bottom: 18px; }
.q-title { font-size: 13px; font-weight: 500; margin-bottom: 8px; }
.opt { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: 1px solid var(--line); border-radius: var(--radius); margin-bottom: 6px; cursor: pointer; font-size: 13px; }
.opt:hover { border-color: var(--primary); }
</style>
