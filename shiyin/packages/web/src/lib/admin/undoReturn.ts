/**
 * 撤销打回（审核误触）：审核页、任务包审核列表“录制中”、批次详情抽屉、打回成功的提示条共用。
 * 条件由后端判定：包在“打回重录中”、兼职打回后还没重录、打回作废的句子都能找回原录音。
 */
import { get, post } from '../api';
import { toast } from '../toast';

export interface UndoReturnInfo {
  ok: boolean;
  reason?: string;
  /** 撤销后回到的状态 */
  from: 'submitted' | 'approved' | null;
  /** 恢复原录音的句数 */
  restore: number;
  /** 打回后兼职新录的条数 */
  newRecordings: number;
}

export const undoReturnInfo = (pid: number) => get<UndoReturnInfo>(`/api/review/packages/${pid}/undo-return`);

/** 列表行上：打回中的包（录制中、退回过、没截止时间）且兼职打回后没录过，才显示可点的“撤销打回” */
export const isReturning = (p: { status?: string; returnedCount: number; deadlineAt: string | null }) =>
  (p.status === undefined || p.status === 'claimed') && p.returnedCount > 0 && !p.deadlineAt;

export function undoReturnMessage(i: UndoReturnInfo, workerName?: string | null): string {
  const to = i.from === 'approved' ? '“已通过”（录音重新计入兼职时长）' : '“待审核”（回到审核队列原来的位置）';
  return `恢复到打回前的${to}；${i.restore ? `打回时要求重录的 ${i.restore} 句恢复原录音；` : ''}${workerName ?? '兼职'}那边的退回原因撤掉，打回次数减 1。`;
}

/** 执行撤销，成功后弹提示 */
export async function undoReturn(pid: number): Promise<UndoReturnInfo> {
  const r = await post<UndoReturnInfo>(`/api/review/packages/${pid}/undo-return`);
  toast(`已撤销打回，任务包恢复为${r.from === 'approved' ? '“已通过”' : '“待审核”'}`);
  return r;
}

/** 打回成功的提示条：几秒内可以一键撤销（误触时最快的补救） */
export function toastReturned(text: string, pid: number, after: () => unknown) {
  toast(text, 'ok', 8000, {
    label: '撤销',
    run: async () => {
      try {
        await undoReturn(pid);
        await after();
      } catch (err) {
        toast(`撤销失败：${(err as Error).message}`, 'bad');
      }
    },
  });
}
