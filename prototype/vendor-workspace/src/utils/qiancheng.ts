/**
 * 千城交付检查（前端实时版）。规则与后端 app/shiyin_qiancheng.py 的 lint_transcript / annotation_checks 一致：
 * errors 拦提交、导出时剔除；warnings 只提示。改规则时两边一起改。
 */

export const MIN_VOICE = 2
export const MAX_VOICE = 60
export const SIL_MIN = 0.1
export const SIL_MAX = 0.5

const PUNCT = '，。？！；：、'
const END_OK = '。？！…”’」』）》'
const FILLERS = new Set('嗯啊哦呃哈呀唉哎噢喔呵嘿额欸诶哼呐嘛啦呢吧')
const HALF = new Set([',', '?', '!', ';', ':', '(', ')'])
const EMOJI = /[\u{1F300}-\u{1FAFF}☀-➿�]/u

const latin = (c?: string) => !!c && /[A-Za-z0-9]/.test(c)
const digit = (c?: string) => !!c && /[0-9]/.test(c)

export function lintTranscript(text: string): string[] {
  if (!text || !text.trim()) return ['转写为空']
  const errs: string[] = []
  if (text !== text.trim()) errs.push('开头或结尾有空格')
  const chars = Array.from(text)
  chars.forEach((c, i) => {
    const prev = chars[i - 1]
    const next = chars[i + 1]
    if (c === ' ') {
      if (i > 0 && i < chars.length - 1 && !(latin(prev) && latin(next))) errs.push('有多余空格')
    } else if (c === '　' || /\s/.test(c)) {
      errs.push('有全角空格、换行或制表符')
    } else if (HALF.has(c)) {
      if (!(c === ':' && digit(prev) && digit(next))) errs.push(`半角标点“${c}”`)
    } else if (c === '.') {
      if (!(latin(prev) && latin(next))) errs.push('半角“.”')
    } else if (c === '"' || c === "'") {
      errs.push('半角引号')
    } else if (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f || EMOJI.test(c)) {
      errs.push('有乱码、表情或控制字符')
    }
    if (PUNCT.includes(c) && next && PUNCT.includes(next)) errs.push(`标点连用“${c}${next}”`)
  })
  if (!END_OK.includes(chars[chars.length - 1])) errs.push('句尾缺标点')
  const core = chars.filter((c) => !PUNCT.includes(c) && !END_OK.includes(c) && c.trim())
  if (core.length && core.every((c) => FILLERS.has(c))) errs.push('整句只有语气词')
  return Array.from(new Set(errs))
}

const r3 = (x: number) => Math.round(x * 1000) / 1000

export function qianchengChecks(
  segs: { start: number; end: number; text: string }[],
  fileSec: number,
  standardText: string
): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  if (segs.length !== 1) errors.push(`千城要求一条音频一段，现在有 ${segs.length} 段`)
  const seg = segs[0]
  if (seg) {
    const start = r3(Number(seg.start) || 0)
    const end = r3(Number(seg.end) || 0)
    const voice = r3(end - start)
    if (!(start >= 0 && start < end && (!fileSec || end <= fileSec + 0.01))) errors.push('起止时间异常')
    else if (!(voice >= MIN_VOICE && voice <= MAX_VOICE)) errors.push(`有效时长 ${voice}s 不在 2～60s`)
    lintTranscript(seg.text || '').forEach((e) => errors.push('转写：' + e))
    if (start < end) {
      if (!(start >= SIL_MIN - 0.005 && start <= SIL_MAX + 0.005)) warnings.push(`开头静音 ${Math.round(start * 1000)}ms，建议 100～500ms`)
      if (fileSec) {
        const tail = r3(fileSec - end)
        if (!(tail >= SIL_MIN - 0.005 && tail <= SIL_MAX + 0.005)) warnings.push(`结尾静音 ${Math.round(tail * 1000)}ms，建议 100～500ms`)
      }
    }
  }
  if (!standardText.trim()) errors.push('缺少普通话文本')
  return { errors, warnings }
}

/** 千城转写规范，标注页「作业规则」与质检页共用 */
export const QIANCHENG_RULES = [
  '一条录音只标一段：起点、终点贴合人声，前后各留 100～500ms 静音。',
  '有效时长（终点 − 起点）须在 2～60 秒之间。',
  '转写写发音人实际说出的方言内容，对照「方言原文」，读错、漏读、多读都按实际声音改。',
  '标点用全角：，。？！；：、 ，句尾必须有标点；不用半角 , . ? ! 和英文引号。',
  '不加多余空格；英文单词、数字之间的空格保留，时间可写 14:30。',
  '不写只有语气词的句子（如「嗯嗯。」）；整句听不清、录音残缺、多人说话、不是该方言的，点「标记无效」并选原因。',
  '提交前看右侧检查：红色错误必须改完才能提交；黄色提示（首尾静音）尽量调整。'
]

export const QIANCHENG_TERMS: [string, string, string][] = [
  ['方言原文', '发音人照着读的方言句子', '对照用，以实际声音为准'],
  ['普通话', '方言原文对应的标准普通话', '交付必需，不需要标注员修改'],
  ['有效时长', '终点 − 起点', '2～60 秒'],
  ['首尾静音', '音频开头到起点、终点到音频结尾', '各 100～500ms'],
  ['标记无效', '整条不能交付', '不进千城交付包']
]
