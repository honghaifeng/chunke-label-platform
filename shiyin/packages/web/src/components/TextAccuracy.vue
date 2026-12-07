<script setup lang="ts">
/** 任务包的方言文本正确率：总字数 · 错字数 · 错误占比；正确率低于 95% 标红 */
import { computed } from 'vue';

const props = defineProps<{ chars?: number; errors?: number; accuracy?: number | null }>();
const low = computed(() => props.accuracy !== null && props.accuracy !== undefined && props.accuracy < 0.95);
const rate = computed(() => (props.chars ? `${(((props.errors ?? 0) / props.chars) * 100).toFixed(1)}%` : '—'));
</script>

<template>
  <span v-if="accuracy === null || accuracy === undefined" class="muted">—</span>
  <span v-else class="acc" :class="{ bad: low }" :title="`审核后文本与甲方原文逐字比对（标点不计）：原文 ${chars} 字，错 ${errors} 字，正确率 ${(accuracy * 100).toFixed(1)}%`">
    {{ chars }} 字 · 错 {{ errors }} · {{ rate }}
  </span>
</template>

<style scoped>
.acc { white-space: nowrap; font-size: 12px; }
.acc.bad { color: var(--bad, #c0392b); font-weight: 600; }
</style>
