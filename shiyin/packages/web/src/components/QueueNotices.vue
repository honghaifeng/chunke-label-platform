<script setup lang="ts">
import { recQueue, removeFailed } from '../lib/recordingQueue';

/** hideLogin：页面自己处理“登录过期”（录音页在当前页弹出登录，不离开页面） */
defineProps<{ hideLogin?: boolean }>();
</script>

<template>
  <div v-if="recQueue.needLogin && !hideLogin" class="banner bad">登录已过期，录音都还在手机里。<RouterLink :to="{ path: '/login', query: { next: $route.fullPath } }">重新登录</RouterLink>后会自动上传。</div>
  <div v-if="recQueue.otherAccounts" class="banner warn small">本机还有其他账号未上传的录音 {{ recQueue.otherAccounts }} 条，请用原账号登录上传。</div>
  <div v-for="(n, i) in recQueue.notices" :key="'n' + i" class="banner warn row between">
    <span>{{ n }}</span><button class="link" @click="recQueue.notices.splice(i, 1)">知道了</button>
  </div>
  <div v-for="f in recQueue.failed" :key="f.id" class="banner bad row between">
    <span>{{ f.label }} 上传被拒：{{ f.error }}</span><button class="link" @click="removeFailed(f.id)">删除</button>
  </div>
</template>

<style scoped>
.link { background: none; border: 0; color: var(--accent); padding: 0; font-size: 13px; white-space: nowrap; }
</style>
