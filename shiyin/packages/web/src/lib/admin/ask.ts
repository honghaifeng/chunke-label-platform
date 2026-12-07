/**
 * 页内确认框的状态（配合 components/ConfirmDialog.vue，替代浏览器 confirm / prompt）。
 * run 抛错时弹红色 toast、弹窗保持打开，用户可以改了再点或者取消；成功后自动关闭。
 */
import { ref } from 'vue';
import { errMsg } from './run';
import { toast } from '../toast';

export interface AskOptions {
  title: string;
  message?: string;
  okText?: string;
  danger?: boolean;
  run: () => Promise<unknown>;
  /** 用户取消（点取消、遮罩、Esc）时调用，比如把下拉框恢复原值 */
  onCancel?: () => void;
}

export function useAsk() {
  const ask = ref<AskOptions | null>(null);
  const busy = ref(false);
  function open(o: AskOptions) {
    ask.value = o;
  }
  async function confirm() {
    const a = ask.value;
    if (!a || busy.value) return;
    busy.value = true;
    try {
      await a.run();
      // run 里可能换成了下一个确认框（如正确率不达标再确认一次），那就别关
      if (ask.value === a) ask.value = null;
    } catch (err) {
      toast(errMsg(err), 'bad');
    } finally {
      busy.value = false;
    }
  }
  function cancel() {
    if (busy.value) return;
    const a = ask.value;
    ask.value = null;
    a?.onCancel?.();
  }
  return { ask, busy, open, confirm, cancel };
}
