<script setup lang="ts">
import { ref } from 'vue'
import Modal from '@/components/Modal.vue'
import { vendorApi, type ShiyinImportResp } from '@/api/vendor'
import { toast } from '@/composables/toast'

const props = defineProps<{ pid: number }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'done', r: ShiyinImportResp): void }>()

const file = ref<File | null>(null)
const dialectPy = ref('')
const batchName = ref('')
const busy = ref(false)
const result = ref<ShiyinImportResp | null>(null)

function pick(e: Event) {
  file.value = (e.target as HTMLInputElement).files?.[0] || null
}

async function submit() {
  if (!file.value) return toast('请选择拾音导出的语音包 zip', 'err')
  const form = new FormData()
  form.append('file', file.value, file.value.name)
  form.append('dialect_py', dialectPy.value.trim())
  form.append('batch_name', batchName.value.trim())
  busy.value = true
  try {
    result.value = await vendorApi.shiyinImport(props.pid, form)
    toast(`已导入 ${result.value.created} 条`, 'ok')
    emit('done', result.value)
  } catch (e) {
    toast((e as Error).message || '导入失败', 'err')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal title="导入拾音语音包" @close="emit('close')">
    <p class="hint">
      上传拾音管理后台「按批次导出语音包」生成的 zip。每条录音建一条标注任务，转写和有效发声起止作为预标注；
      千城交付需要的省市县、发音人、方言等信息会一起带进来。重复的录音（同一 audio_id）自动跳过。
    </p>
    <div class="f">
      <label>语音包 zip <span class="req">*</span></label>
      <input type="file" accept=".zip,application/zip" @change="pick" />
    </div>
    <div class="f">
      <label>方言拼音（交付目录名）</label>
      <input v-model="dialectPy" class="input" placeholder="留空按方言名自动识别，如 西南官话 → xinanguanhua" />
    </div>
    <div class="f">
      <label>任务批次名</label>
      <input v-model="batchName" class="input" placeholder="留空用“拾音 · 批次名”" />
    </div>
    <div v-if="result" class="result">
      新建 <b>{{ result.created }}</b> 条任务，跳过重复 <b>{{ result.skipped }}</b> 条，批次「{{ result.batch }}」。
      <ul v-if="result.problems.length" class="problems">
        <li v-for="(p, i) in result.problems.slice(0, 20)" :key="i">{{ p }}</li>
        <li v-if="result.problems.length > 20">… 共 {{ result.problems.length }} 个问题</li>
      </ul>
    </div>
    <template #foot>
      <button class="btn" @click="emit('close')">{{ result ? '完成' : '取消' }}</button>
      <button class="btn primary" :disabled="busy || !file" @click="submit">{{ busy ? '导入中…' : '开始导入' }}</button>
    </template>
  </Modal>
</template>

<style scoped>
.hint { font-size: 12px; color: var(--ink-3); line-height: 1.7; margin: 0 0 12px; }
.f { margin-bottom: 12px; }
.f label { display: block; font-size: 12px; color: var(--ink-3); margin-bottom: 4px; }
.f .input { width: 100%; }
.req { color: var(--danger); }
.result { font-size: 13px; background: #f6f8fa; border-radius: 6px; padding: 10px 12px; }
.problems { margin: 6px 0 0; padding-left: 18px; color: var(--danger); font-size: 12px; max-height: 160px; overflow: auto; }
</style>
