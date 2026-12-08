<script setup lang="ts">
import { onMounted } from 'vue';

/** quiet：没有待上传、也没断网时不显示（首页用；录音页一直显示） */
defineProps<{ quiet?: boolean }>();
import { drainRecordings, recQueue, startRecordingQueue } from '../lib/recordingQueue';

onMounted(() => startRecordingQueue());
</script>

<template>
  <div v-if="!quiet || recQueue.pending || !recQueue.online || recQueue.storageBroken" class="qbar">
    <span v-if="recQueue.storageBroken" class="warn" title="这个浏览器不让网页在手机上暂存录音，录完会直接上传，请保持网络畅通">手机暂存不可用，录音直接上传 ·</span>
    <span v-if="recQueue.progress" class="ok-text">正在上传第 {{ recQueue.progress.current }}/{{ recQueue.progress.total }} 条</span>
    <span v-else :class="{ warn: !recQueue.online }">{{ recQueue.online ? '' : '离线 · ' }}待上传 {{ recQueue.pending }}</span>
    <span v-if="recQueue.pending && recQueue.retryError && !recQueue.progress" class="err" :title="recQueue.retryError">{{ recQueue.retryError }}</span>
    <button v-if="recQueue.pending && !recQueue.progress" class="link" @click="drainRecordings(true)">立即上传</button>
  </div>
</template>

<style scoped>
.qbar { font-size: 13px; color: var(--muted); display: flex; align-items: center; gap: 6px; min-width: 0; }
.err { color: var(--red); max-width: 9em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ok-text { color: var(--accent); }
.link { background: none; border: 0; color: var(--accent); padding: 0; font-size: 13px; white-space: nowrap; }
</style>
