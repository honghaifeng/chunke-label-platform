/** 轻提示：操作结果在右上角冒一下，几秒后自动消失（替代浏览器 alert） */
import { reactive } from 'vue';

export interface ToastItem { id: number; text: string; tone: 'ok' | 'bad' | 'info' }
export const toasts = reactive<ToastItem[]>([]);
let seq = 0;

export function toast(text: string, tone: ToastItem['tone'] = 'ok', ms = tone === 'bad' ? 5000 : 2800) {
  const id = ++seq;
  toasts.push({ id, text, tone });
  setTimeout(() => {
    const i = toasts.findIndex((t) => t.id === id);
    if (i >= 0) toasts.splice(i, 1);
  }, ms);
}
