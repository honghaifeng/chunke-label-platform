<script setup lang="ts">
/**
 * 确认弹窗（替代浏览器 confirm / prompt）。默认插槽放额外内容（比如输入框）。
 * 点“确定”触发 confirm；busy 时按钮转圈不可点。
 */
import { onMounted, onUnmounted } from 'vue';
import Icon from './Icon.vue';

const props = withDefaults(defineProps<{ title: string; message?: string; okText?: string; danger?: boolean; busy?: boolean; okDisabled?: boolean }>(), {
  message: '', okText: '确定', danger: false, busy: false, okDisabled: false,
});
const emit = defineEmits<{ confirm: []; cancel: [] }>();
const onKey = (e: KeyboardEvent) => {
  // 中文输入法选词 / 上屏时也会触发 Enter、Esc，这时不处理，免得误触确定或关掉弹窗
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') return emit('cancel');
  if (e.key !== 'Enter') return;
  const tag = (e.target as HTMLElement)?.tagName;
  // 多行输入框里 Enter 是换行；焦点在按钮 / 链接上时交给它自己（比如延期的“6 小时”快捷按钮）
  if (tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A') return;
  if (!props.busy && !props.okDisabled) emit('confirm');
};
onMounted(() => window.addEventListener('keydown', onKey));
onUnmounted(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <Teleport to="body">
    <div class="modal-mask" @click.self="emit('cancel')">
      <div class="modal dlg" role="dialog" aria-modal="true">
        <div class="dlg-head">
          <span class="dlg-icon" :class="{ danger }"><Icon :name="danger ? 'alert' : 'package'" /></span>
          <div class="grow">
            <div class="dlg-title">{{ title }}</div>
            <div v-if="message" class="dlg-msg">{{ message }}</div>
          </div>
          <button class="icon-btn" title="关闭" @click="emit('cancel')"><Icon name="x" /></button>
        </div>
        <div v-if="$slots.default" class="dlg-body"><slot /></div>
        <div class="modal-foot">
          <button class="btn" :disabled="busy" @click="emit('cancel')">取消</button>
          <button class="btn" :class="danger ? 'danger-solid' : 'primary'" :disabled="busy || okDisabled" @click="emit('confirm')">{{ busy ? '处理中…' : okText }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.dlg { width: min(460px, 100%); animation: pop .16s ease-out; }
.dlg-head { display: flex; align-items: flex-start; gap: 12px; padding: 18px 18px 6px; }
.dlg-icon { flex: none; width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center; background: var(--accent-weak); color: var(--accent); }
.dlg-icon.danger { background: var(--red-weak); color: var(--red); }
.dlg-title { font-size: 16px; font-weight: 600; line-height: 36px; }
.dlg-msg { font-size: 13px; color: var(--muted); line-height: 1.6; margin-top: -4px; white-space: pre-line; }
.dlg-body { padding: 10px 18px 16px 66px; }
.icon-btn { border: 0; background: none; color: var(--faint); padding: 6px; border-radius: 6px; display: grid; place-items: center; }
.icon-btn:hover { background: #f3f4f6; color: var(--ink); }
.modal-foot { border-top: 0; padding-top: 4px; padding-bottom: 16px; }
.danger-solid { background: var(--red); border-color: var(--red); color: #fff; }
.danger-solid:hover:not(:disabled) { background: #dc2626 !important; border-color: #dc2626 !important; color: #fff !important; }
@keyframes pop { from { opacity: 0; transform: translateY(6px) scale(.98); } }
</style>
