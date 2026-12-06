/**
 * 轮询（导出进度等）：tick 返回 true 表示还要继续。
 * - 出错不静默停止：按 2、4、8… 倍退避重试（最长 30 秒），错误信息放在 error 里给页面显示；
 * - 组件卸载后不再挂新的定时器（请求在路上时卸载，回来也不会再续上）；
 * - 手动刷新（再次调用 run）时，之前在路上的那一轮回来后不再续定时器，避免出现两条轮询链。
 */
import { onBeforeUnmount, ref } from 'vue';
import { errMsg } from './run';

export function usePoller(tick: () => Promise<boolean>, interval = 1500, maxInterval = 30_000) {
  const error = ref('');
  let timer: number | undefined;
  let unmounted = false;
  let gen = 0;
  let fails = 0;

  async function run() {
    window.clearTimeout(timer);
    const my = ++gen;
    let next: number | null = null;
    try {
      const more = await tick();
      fails = 0;
      error.value = '';
      if (more) next = interval;
    } catch (err) {
      fails++;
      next = Math.min(maxInterval, interval * 2 ** fails);
      error.value = `${errMsg(err)}（${Math.round(next / 1000)} 秒后自动重试）`;
    }
    // 卸载了，或者期间又发起了新一轮：不再续
    if (unmounted || my !== gen || next === null) return;
    timer = window.setTimeout(() => void run(), next);
  }

  onBeforeUnmount(() => {
    unmounted = true;
    window.clearTimeout(timer);
  });
  return { run, error };
}
