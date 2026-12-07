import { onMounted, onUnmounted, ref } from 'vue';

/** 每 30 秒刷新一次的“当前时间”，用于倒计时显示 */
export function useNow(intervalMs = 30_000) {
  const now = ref(Date.now());
  let t: ReturnType<typeof setInterval> | undefined;
  onMounted(() => (t = setInterval(() => (now.value = Date.now()), intervalMs)));
  onUnmounted(() => clearInterval(t));
  return now;
}
