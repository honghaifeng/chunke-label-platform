<script setup lang="ts">
/** 拆分任务包：选每包几句，实时预览拆成几个包、各几句；按顺序拆，前面的留在原包 */
import { computed, ref } from 'vue';
import { post } from '../lib/api';
import { toast } from '../lib/toast';
import ConfirmDialog from './ConfirmDialog.vue';

const props = defineProps<{ pkg: { id: number; seq: number; size: number; county: string; city?: string; province?: string } }>();
const emit = defineEmits<{ close: []; done: [created: number] }>();

const size = ref(Math.ceil(props.pkg.size / 2));
const busy = ref(false);
const err = ref('');
const valid = computed(() => Number.isInteger(size.value) && size.value >= 1 && size.value < props.pkg.size);
const parts = computed(() => {
  if (!valid.value) return [];
  const out: number[] = [];
  for (let left = props.pkg.size; left > 0; left -= size.value) out.push(Math.min(size.value, left));
  return out;
});
/** 常用拆法：对半、每包 5/10/20 句（只列有意义的） */
const presets = computed(() => {
  const n = props.pkg.size;
  const list: Array<[string, number]> = [['对半', Math.ceil(n / 2)]];
  for (const k of [5, 10, 20, 50]) if (k < n && k !== Math.ceil(n / 2)) list.push([`每包 ${k} 句`, k]);
  return list.slice(0, 4);
});

async function submit() {
  if (!valid.value) return;
  busy.value = true;
  err.value = '';
  try {
    const r = await post<{ created: number }>(`/api/batches/packages/${props.pkg.id}/split`, { size: size.value });
    toast(`已拆成 ${r.created + 1} 个任务包`);
    emit('done', r.created);
    emit('close');
  } catch (e) {
    err.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <ConfirmDialog
    :title="`拆分 ${pkg.county} · 第 ${pkg.seq} 包`"
    :message="`共 ${pkg.size} 句，按原顺序拆分：前面的留在本包，其余依次放进新建的任务包。`"
    :ok-text="valid ? `拆成 ${parts.length} 个包` : '拆分'"
    :busy="busy"
    :ok-disabled="!valid"
    @confirm="submit"
    @cancel="emit('close')"
  >
    <div class="presets">
      <button v-for="[label, v] in presets" :key="label" class="chip" :class="{ on: size === v }" @click="size = v">{{ label }}</button>
    </div>
    <label class="size">
      每包
      <span class="stepper">
        <button :disabled="size <= 1" @click="size = Math.max(1, size - 1)">−</button>
        <input v-model.number="size" type="number" min="1" :max="pkg.size - 1" />
        <button :disabled="size >= pkg.size - 1" @click="size = Math.min(pkg.size - 1, size + 1)">+</button>
      </span>
      句
    </label>
    <div v-if="valid" class="preview">
      <div class="bar">
        <div v-for="(n, i) in parts" :key="i" class="seg" :class="{ keep: i === 0 }" :style="{ flex: n }" :title="`${i === 0 ? `第 ${pkg.seq} 包（原包）` : `新包 ${i}`}：${n} 句`">{{ n }}</div>
      </div>
      <div class="legend"><span class="dot keep" />原包留 {{ parts[0] }} 句<span class="dot" />新建 {{ parts.length - 1 }} 个包</div>
    </div>
    <p v-else class="hint bad">每包句数要在 1 到 {{ pkg.size - 1 }} 之间</p>
    <p v-if="err" class="hint bad">{{ err }}</p>
  </ConfirmDialog>
</template>

<style scoped>
.presets { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.chip { height: 28px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--line); background: #fff; font-size: 13px; color: var(--ink-2); }
.chip:hover { border-color: var(--accent); color: var(--accent); }
.chip.on { background: var(--accent-weak); border-color: var(--accent); color: var(--accent); font-weight: 500; }
.size { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.stepper { display: inline-flex; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
.stepper button { width: 32px; border: 0; background: #f9fafb; font-size: 16px; color: var(--ink-2); }
.stepper button:hover:not(:disabled) { background: var(--accent-weak); color: var(--accent); }
.stepper button:disabled { color: var(--faint); cursor: default; }
.stepper input { width: 56px; height: 32px; border: 0; border-left: 1px solid var(--line); border-right: 1px solid var(--line); text-align: center; font-size: 15px; font-weight: 600; outline: none; -moz-appearance: textfield; }
.stepper input::-webkit-inner-spin-button { -webkit-appearance: none; }
.preview { margin-top: 14px; }
.bar { display: flex; gap: 3px; height: 30px; }
.seg { min-width: 24px; border-radius: 5px; background: #dbeafe; color: var(--accent-hover); font-size: 12px; font-weight: 600; display: grid; place-items: center; }
.seg.keep { background: var(--accent); color: #fff; }
.legend { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 12px; color: var(--muted); }
.dot { width: 8px; height: 8px; border-radius: 2px; background: #dbeafe; margin-left: 8px; }
.dot.keep { background: var(--accent); margin-left: 0; }
.hint { font-size: 12px; margin: 10px 0 0; }
</style>
