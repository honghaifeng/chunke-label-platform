/**
 * 转写文本规范检查（甲方《验收标准》4.1 + 《交付格式》raw_transcript 允许的符号）。
 * 录音员在手机上改 transcript 时就检查，服务端入库前再查一次。
 */

export interface TextIssue {
  code: string;
  level: 'error' | 'warn';
  message: string;
  /** 问题所在位置（字符下标），没有具体位置时为 -1 */
  index: number;
}

/** 句内标点（全角） */
const PUNCT = '，。？！；：、';
/** 可以作为句尾的字符 */
const END_OK = '。？！…”’」』）》';
/** 交付格式允许保留的特殊符号 */
const ALLOWED_SYMBOLS = '¥$€£₩%‰√∞π±+-×÷=^°℃℉㎡㎥μΩℓ@#&*©®™αβγΔλω·《》“”‘’（）——…「」『』';
/** 整句纯语气词判无效 */
const FILLERS = '嗯啊哦呃哈呀唉哎噢喔呵嘿额欸诶哼呐嘛啦呢吧';

const HALF_TO_FULL: Record<string, string> = { ',': '，', '?': '？', '!': '！', ';': '；', ':': '：', '(': '（', ')': '）' };

const isCjk = (c: string) => /[㐀-䶿一-鿿豈-﫿\u{20000}-\u{3134f}]/u.test(c);
const isLatinOrDigit = (c: string | undefined) => !!c && /[A-Za-z0-9]/.test(c);
const isDigit = (c: string | undefined) => !!c && /[0-9]/.test(c);

export function lintTranscript(text: string): TextIssue[] {
  const issues: TextIssue[] = [];
  const add = (code: string, level: 'error' | 'warn', message: string, index = -1) => issues.push({ code, level, message, index });
  if (typeof text !== 'string' || !text.trim()) {
    add('empty', 'error', '转写不能为空');
    return issues;
  }
  const chars = Array.from(text);
  if (text !== text.trim()) add('edge_space', 'error', '开头或结尾有空格');

  chars.forEach((c, i) => {
    const prev = chars[i - 1];
    const next = chars[i + 1];
    if (c === ' ') {
      // 只允许英文单词之间的空格，如 Mary Wang
      if (!(isLatinOrDigit(prev) && isLatinOrDigit(next)) && i > 0 && i < chars.length - 1) add('space', 'error', '不能有多余空格（英文单词之间除外）', i);
    } else if (c === '　' || /\s/.test(c)) {
      add('space', 'error', '不能有全角空格、换行或制表符', i);
    } else if (c in HALF_TO_FULL) {
      // 数字之间的冒号（14:30）允许
      if (!(c === ':' && isDigit(prev) && isDigit(next))) add('half_punct', 'error', `半角标点“${c}”要改成全角“${HALF_TO_FULL[c]}”`, i);
    } else if (c === '.') {
      // 小数点、邮箱、网址里的点允许；其它多半是句号写成了半角
      if (!(isLatinOrDigit(prev) && isLatinOrDigit(next))) add('half_punct', 'error', '半角“.”要改成全角“。”', i);
    } else if (c === '"' || c === "'") {
      add('half_punct', 'error', '半角引号要改成全角“”或‘’', i);
    } else if (/[\u0000-\u001f\u007f�]/.test(c) || /\p{Extended_Pictographic}/u.test(c)) {
      add('illegal_char', 'error', `不允许的字符（乱码、表情或控制字符）`, i);
    } else if (!isCjk(c) && !isLatinOrDigit(c) && !PUNCT.includes(c) && !ALLOWED_SYMBOLS.includes(c) && c !== '-' && c !== '.') {
      add('rare_char', 'warn', `少见字符“${c}”，请确认`, i);
    }
    if (PUNCT.includes(c) && next && PUNCT.includes(next)) add('double_punct', 'error', `标点不能连用：“${c}${next}”`, i);
  });

  const last = chars[chars.length - 1];
  if (!END_OK.includes(last)) add('no_end_punct', 'error', '句尾要加标点（。？！）', chars.length - 1);

  const core = chars.filter((c) => !PUNCT.includes(c) && !END_OK.includes(c) && c.trim());
  if (core.length && core.every((c) => FILLERS.includes(c))) add('filler_only', 'error', '整句只有语气词，判无效');

  return issues;
}

export const hasTextErrors = (issues: TextIssue[]) => issues.some((i) => i.level === 'error');

/**
 * 一键修正：半角标点转全角（数字间冒号、数字/英文间的点除外），去掉汉字之间的空格，去掉首尾空白，句尾缺标点补句号。
 * 引号方向无法可靠判断，不自动改。
 */
export function normalizeTranscript(text: string): string {
  const chars = Array.from(text.trim());
  const out: string[] = [];
  chars.forEach((c, i) => {
    const prev = chars[i - 1];
    const next = chars[i + 1];
    if ((c === ' ' || c === '　') && !(isLatinOrDigit(prev) && isLatinOrDigit(next))) return;
    if (c in HALF_TO_FULL && !(c === ':' && isDigit(prev) && isDigit(next))) return void out.push(HALF_TO_FULL[c]);
    if (c === '.' && !(isLatinOrDigit(prev) && isLatinOrDigit(next))) return void out.push('。');
    out.push(c);
  });
  // 句尾没有标点就补一个句号
  if (out.length && !END_OK.includes(out[out.length - 1])) out.push('。');
  return out.join('');
}
