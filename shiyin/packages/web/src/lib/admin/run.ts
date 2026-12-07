/** 管理后台写操作的统一包装：成功弹 toast（可选），失败弹红色 toast，不再静默失败 */
import { toast } from '../toast';

/** 取错误信息 */
export const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * 执行一个写操作。okMsg 可以是字符串，也可以是函数（在操作成功后才计算，方便用接口返回值拼提示）。
 * 返回是否成功，调用方据此决定要不要回滚界面。
 */
export async function run(fn: () => Promise<unknown>, okMsg?: string | (() => string)): Promise<boolean> {
  try {
    await fn();
    const m = typeof okMsg === 'function' ? okMsg() : okMsg;
    if (m) toast(m);
    return true;
  } catch (err) {
    toast(errMsg(err), 'bad');
    return false;
  }
}
