import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';
import { parseAliPackage } from '../src/import/aliPackage';
import { readRefDurations } from '../src/import/refDuration';

/** 仿甲方 .NET 生成的 xlsx：表头 duration 在 C 列，数据里时长却在 A 列、原文在 D 列 */
function fakeXlsx(rows: Array<[number, string, string]>) {
  const cell = (r: string, v: string | number) => (typeof v === 'number' ? `<x:c r="${r}"><x:v>${v}</x:v></x:c>` : `<x:c r="${r}" t="str"><x:v>${v}</x:v></x:c>`);
  const head = ['audio_id', 'audio_path', 'duration', 'start_time', 'end_time', 'raw_transcript', 'transcript', 'standardized_text'];
  const xml = `<?xml version="1.0" encoding="utf-8"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>`
    + `<x:row r="1">${head.map((h, i) => cell(`${String.fromCharCode(65 + i)}1`, h)).join('')}</x:row>`
    + rows.map(([d, raw, std], i) => `<x:row r="${i + 2}">${cell(`A${i + 2}`, d)}${cell(`D${i + 2}`, raw)}${cell(`G${i + 2}`, raw)}${cell(`H${i + 2}`, std)}</x:row>`).join('')
    + `</x:sheetData></x:worksheet>`;
  const z = new AdmZip();
  z.addFile('xl/worksheets/sheet1.xml', Buffer.from(xml));
  return new Uint8Array(z.toBuffer());
}
const jsonl = (texts: string[]) => texts.map((t) => JSON.stringify({
  audio_id: '', audio_path: '', duration: null,
  segments: [{ raw_transcript: t, transcript: t, standardized_text: `${t}（普）`, extra_info: { language: '西南官话', 省级: '湖北省', 地级: '十堰市', '区/县级': '竹溪县' } }],
})).join('\n');

describe('参考时长：需求包 xlsx 的预估时长', () => {
  it('列错位也能按原文对上', () => {
    const m = readRefDurations(fakeXlsx([[2.5, '明儿你来时。', '明天你来时。'], [5.25, '昨儿借的卷尺。', '昨天借的卷尺。']]));
    expect(m.get('明儿你来时。')).toBe(2.5);
    expect(m.get('昨儿借的卷尺。')).toBe(5.25);
    expect(m.has('duration')).toBe(false);
  });

  it('导入时写进每句；xlsx 里对不上的按甲方规则算；xlsx 不算忽略的文件', () => {
    const plan = parseAliPackage([
      { path: 'demo/shiyan/zhuxixian/hubei_shiyan_zhuxixian_metadata.jsonl', bytes: new TextEncoder().encode(jsonl(['明儿你来时。', '昨儿借的卷尺。', '新加的一句。'])) },
      { path: 'demo/shiyan/zhuxixian/西南官话_湖北省_十堰市_竹溪县.xlsx', bytes: fakeXlsx([[2.5, '明儿你来时。', ''], [5.25, '昨儿借的卷尺。', '']]) },
    ]);
    expect(plan.counties[0].lines.map((l) => l.refSec)).toEqual([2.5, 5.25, 1.5]); // “新加的一句。（普）”6 个汉字
    expect(plan.ignored).toEqual([]);
  });

  it('坏的 xlsx 不影响导入', () => {
    expect(readRefDurations(new Uint8Array([1, 2, 3])).size).toBe(0);
  });

  // 本机有真实需求包时顺便核对（不提交到仓库）
  const real = join(__dirname, '../../../testkit/private/需求包/试录-春客11-16');
  it.skipIf(!existsSync(real))('真实需求包：每句都有参考时长', () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    const plan = parseAliPackage(walk(real).map((p) => ({ path: relative(real, p).replace(/\\/g, '/'), bytes: new Uint8Array(readFileSync(p)) })));
    expect(plan.counties.length).toBeGreaterThan(0);
    for (const c of plan.counties) expect(c.lines.filter((l) => l.refSec === null)).toEqual([]);
  });
});
