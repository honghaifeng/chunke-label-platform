<script setup lang="ts">
import { dismissToast, toasts, type ToastItem } from '../lib/toast';

function act(t: ToastItem) {
  dismissToast(t.id);
  void t.action?.run();
}
import Icon from './Icon.vue';
</script>

<template>
  <div class="toast-host">
    <TransitionGroup name="toast">
      <div v-for="t in toasts" :key="t.id" class="toast" :class="t.tone">
        <Icon :name="t.tone === 'bad' ? 'alert' : 'check'" />
        <span>{{ t.text }}</span>
        <button v-if="t.action" class="toast-act" @click="act(t)">{{ t.action.label }}</button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toast-host { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); z-index: 100; display: flex; flex-direction: column; align-items: center; gap: 8px; pointer-events: none; }
.toast { display: flex; align-items: center; gap: 8px; padding: 10px 18px; border-radius: 999px; background: rgba(17, 24, 39, .92); color: #fff;
  box-shadow: 0 8px 24px rgba(15, 23, 42, .25); font-size: 14px; max-width: min(560px, 90vw); backdrop-filter: blur(4px); }
.toast.ok :deep(svg) { color: #4ade80; }
.toast.bad { background: rgba(185, 28, 28, .95); }
.toast.bad :deep(svg) { color: #fff; }
.toast.info :deep(svg) { color: #93c5fd; }
.toast-act { pointer-events: auto; margin-left: 4px; padding: 2px 10px; border: 1px solid rgba(255, 255, 255, .5); border-radius: 999px; background: transparent; color: #fff; font-size: 13px; cursor: pointer; }
.toast-act:hover { background: rgba(255, 255, 255, .15); }
.toast-enter-active, .toast-leave-active { transition: all .2s ease; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(-8px); }
</style>
