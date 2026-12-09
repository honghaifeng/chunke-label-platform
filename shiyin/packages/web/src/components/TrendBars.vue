<script setup lang="ts">
/**
 * 每日柱状图（单一指标，一个颜色）：带最大值参考线；鼠标移上去在下方显示当天的值。
 * 日期标签只隔几天显示一个，避免重叠。
 */
import { computed, ref } from 'vue';

const props = defineProps<{
  days: Array<{ day: string; value: number; sub?: number }>;
  /** 值的格式化（如小时） */
  fmt: (v: number) => string;
  /** 有 sub 时：柱子里深色部分（如其中已通过）的说明 */
  subLabel?: string;
  height?: number;
}>();
const max = computed(() => Math.max(0, ...props.days.map((d) => d.value)));
const step = computed(() => Math.max(1, Math.ceil(props.days.length / 12)));
const hover = ref<number | null>(null);
const total = computed(() => props.days.reduce((s, d) => s + d.value, 0));
const shown = computed(() => (hover.value === null ? null : props.days[hover.value]));
</script>

<template>
  <div class="trend">
    <div class="plot" :style="{ height: `${height ?? 150}px` }">
      <div class="ref"><span>{{ max ? fmt(max) : '' }}</span></div>
      <div v-for="(d, i) in days" :key="d.day" class="col" @mouseenter="hover = i" @mouseleave="hover = null">
        <div class="bar" :class="{ on: hover === i }" :style="{ height: max ? `${(d.value / max) * 100}%` : '0' }">
          <div v-if="d.sub !== undefined && d.value" class="sub" :style="{ height: `${Math.min(100, (d.sub / d.value) * 100)}%` }" />
        </div>
      </div>
    </div>
    <div class="axis">
      <span v-for="(d, i) in days" :key="d.day">{{ i % step === 0 || i === days.length - 1 ? d.day.slice(5) : '' }}</span>
    </div>
    <div class="tip small">
      <template v-if="shown">{{ shown.day }}：<b>{{ fmt(shown.value) }}</b><template v-if="shown.sub !== undefined">（{{ subLabel }} {{ fmt(shown.sub) }}）</template></template>
      <template v-else>合计 {{ fmt(total) }} · 最高一天 {{ fmt(max) }}<span class="muted"> · 鼠标移到柱子上看当天</span></template>
    </div>
  </div>
</template>

<style scoped>
.trend { padding: 12px 16px 4px; }
.plot { position: relative; display: flex; align-items: flex-end; gap: 2px; border-bottom: 1px solid var(--line); }
.ref { position: absolute; left: 0; right: 0; top: 0; border-top: 1px dashed #e5e7eb; pointer-events: none; }
.ref span { position: absolute; right: 0; top: -16px; font-size: 11px; color: var(--muted); }
.col { flex: 1; min-width: 0; height: 100%; display: flex; align-items: flex-end; cursor: default; }
.bar { width: 100%; background: #bfdbfe; border-radius: 4px 4px 0 0; display: flex; flex-direction: column; justify-content: flex-end; overflow: hidden; }
.bar.on { background: #93c5fd; }
.sub { background: var(--accent); }
.axis { display: flex; gap: 2px; }
.axis span { flex: 1; min-width: 0; font-size: 11px; color: var(--muted); text-align: center; white-space: nowrap; overflow: visible; height: 16px; }
.tip { min-height: 20px; padding: 4px 0 8px; }
</style>
