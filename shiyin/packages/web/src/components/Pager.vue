<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ page: number; size: number; total: number; sizes?: number[] }>();
const emit = defineEmits<{ 'update:page': [number]; 'update:size': [number] }>();
const pages = computed(() => Math.max(1, Math.ceil(props.total / props.size)));
/** 页码按钮：首页、末页、当前页前后各 2 页，中间用省略号 */
const list = computed(() => {
  const out: Array<number | '…'> = [];
  for (let i = 1; i <= pages.value; i++) {
    if (i === 1 || i === pages.value || Math.abs(i - props.page) <= 2) out.push(i);
    else if (out[out.length - 1] !== '…') out.push('…');
  }
  return out;
});
const go = (p: number) => emit('update:page', Math.min(pages.value, Math.max(1, p)));
</script>

<template>
  <div class="pager">
    <span class="small muted">共 {{ total }} 条</span>
    <div class="row">
      <select v-if="sizes" class="input sm" :value="size" @change="emit('update:size', Number(($event.target as HTMLSelectElement).value))">
        <option v-for="s in sizes" :key="s" :value="s">{{ s }} 条/页</option>
      </select>
      <button class="btn sm" :disabled="page <= 1" @click="go(page - 1)">上一页</button>
      <template v-for="(p, i) in list" :key="i">
        <span v-if="p === '…'" class="muted">…</span>
        <button v-else class="btn sm" :class="{ primary: p === page }" @click="go(p)">{{ p }}</button>
      </template>
      <button class="btn sm" :disabled="page >= pages" @click="go(page + 1)">下一页</button>
    </div>
  </div>
</template>

<style scoped>
.pager { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; border-top: 1px solid var(--line); flex-wrap: wrap; }
.pager .row { gap: 4px; }
.input.sm { height: 28px; padding: 0 6px; font-size: 12px; }
</style>
