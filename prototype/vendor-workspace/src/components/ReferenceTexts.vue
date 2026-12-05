<script setup lang="ts">
/** 录音对应的参考文本：方言原文（发音人照着读的句子）和标准普通话，标注、质检时对照。两项都没有时不显示。 */
defineProps<{ dialect?: string; standard?: string }>()
</script>

<template>
  <div v-if="dialect || standard" class="ref-texts">
    <div v-if="dialect" class="ref-row">
      <span class="ref-tag dialect">方言原文</span>
      <span class="ref-body">{{ dialect }}</span>
    </div>
    <div v-if="standard" class="ref-row">
      <span class="ref-tag standard">普通话</span>
      <span class="ref-body">{{ standard }}</span>
    </div>
  </div>
</template>

<style scoped>
.ref-texts { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px; background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 6px; }
.ref-row { display: flex; align-items: baseline; gap: 10px; font-size: 13px; line-height: 1.7; }
.ref-tag { flex: none; font-size: 12px; padding: 0 6px; border-radius: 4px; line-height: 20px; }
.ref-tag.dialect { color: #b45309; background: #fef3c7; }
.ref-tag.standard { color: #1d4ed8; background: #dbeafe; }
.ref-body { color: #1f2937; word-break: break-all; user-select: text; }
</style>
