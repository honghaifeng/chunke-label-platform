/**
 * 任务包审核的共用常量（前后端一致）。
 */

/** 打回时可勾选的问题标签，参照甲方《验收标准》 */
export const REVIEW_TAGS = ['非目标方言', '听不清', '听不懂', '有噪音', '非有效人声', '多说话人', '语音录制错误', '文音不一致', '其他'] as const;

export type ReviewTag = (typeof REVIEW_TAGS)[number];
