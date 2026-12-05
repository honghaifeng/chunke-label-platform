<script setup lang="ts">
import { onMounted } from 'vue';

/** quiet：没有待上传、也没断网时不显示（首页用；录音页一直显示） */
defineProps<{ quiet?: boolean }>();
import { drainRecordings, recQueue, startRecordingQueue } from '../lib/recordingQueue';

onMounted(() => startRecordingQueue());
</script>

<template>
  <div v-if="!quiet || recQueue.pending || !recQueue.online" class="qbar">
    <span :class="{ warn: !recQueue.online }">{{ recQueue.online ? '' : '离线 · ' }}待上传 {{ recQueue.pending }}</span>
    <button v-if="recQueue.pending" class="link" @click="drainRecordings(true)">立即上传</button>
  </div>
</template>

<style scoped>
.qbar { font-size: 13px; color: var(--muted); display: flex; align-items: center; gap: 6px; }
.link { background: none; border: 0; color: var(--accent); padding: 0; font-size: 13px; }
</style>
