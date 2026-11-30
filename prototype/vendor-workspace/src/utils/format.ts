/* 展示层纯函数：时间、时长、分段统计与状态标签。不依赖任何本地演示数据。 */
import type { Segment } from '@/api/types'

export function fmtTime(sec: number) {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  const ms = Math.floor((sec % 1) * 100)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(2, '0')}`
}

export function fmtDuration(sec: number) {
  return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`
}

export interface SegmentStats {
  pending: number
  draft: number
  done: number
  passed: number
  rejected: number
}

export function segmentStats(segments: Segment[], mode: 'annotate' | 'qc' = 'annotate'): SegmentStats {
  if (mode === 'qc') {
    return {
      passed: segments.filter((s) => s.status === 'passed').length,
      rejected: segments.filter((s) => s.status === 'rejected').length,
      pending: segments.filter((s) => s.status !== 'passed' && s.status !== 'rejected').length,
      draft: 0,
      done: 0
    }
  }
  return {
    pending: segments.filter((s) => s.status === 'pending').length,
    draft: segments.filter((s) => s.status === 'draft').length,
    done: segments.filter((s) => s.status === 'done').length,
    passed: 0,
    rejected: 0
  }
}

export function taskStatusTag(status: string): string {
  if (status === '活跃' || status === '启用' || status === '已通过' || status === '已完成') return 'green dot'
  const map: Record<string, string> = {
    待领取: 'gray', 标注中: 'blue', 待质检: 'orange', 质检中: 'orange',
    已退回: 'red', 待返修: 'orange', 返修中: 'blue',
    正常: 'green', 已禁用: 'gray', 待入职: 'orange', 活跃: 'green', 停用: 'gray',
    启用: 'green', 普通成员: 'gray',
    已接收: 'green', 待接收: 'orange', 待学习: 'orange', 已学习: 'green',
    通过: 'green', 不通过: 'red', 已结束: 'gray', 进行中: 'blue', 已暂停: 'orange'
  }
  return map[status] || 'gray'
}

/** 波形演示噪声的可复现随机源（纯算法，不含业务数据）。 */
export function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
