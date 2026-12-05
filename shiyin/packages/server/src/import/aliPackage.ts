/**
 * 解析甲方（阿里）需求包。真实样例（试录-春客11-16）：
 *   试录-春客11-16/shiyan/zhuxixian/hubei_shiyan_zhuxixian_metadata.jsonl     ← 每行一句，音频字段留空待回填
 *   试录-春客11-16/shiyan/zhuxixian/西南官话_湖北省_十堰市_竹溪县.xlsx          ← 同样内容，另有预估时长；只取预估时长作参考时长（见 refDuration.ts）
 * 每行：{"audio_id":"","audio_path":"","duration":null,"segments":[{"raw_transcript":…,"transcript":…,"standardized_text":…,
 *        "extra_info":{"language":"西南官话","省级":"湖北省","地级":"十堰市","区/县级":"竹溪县",…}}]}
 *
 * 目录名、文件名里的拼音以甲方为准（如 enshitujiazumiaozuzizhizhou，不是我们规则生成的 enshi），导出时原样使用。
 */
import AdmZip from 'adm-zip';
import { toPinyin } from './pinyin';
import { estimateRefSec, readRefDurations } from './refDuration';

export interface PackageFile {
  /** 相对路径（文件夹上传时浏览器给的 webkitRelativePath，或 zip 内路径） */
  path: string;
  bytes: Uint8Array;
}

export interface CountyLine {
  lineNo: number;
  rawTranscript: string;
  transcript: string;
  standardizedText: string;
  /** 参考时长（秒）：同目录 xlsx 的预估时长，没有 xlsx 按甲方规则（普通话汉字数 × 0.25 秒）算 */
  refSec: number | null;
  template: unknown;
}

export interface CountyPlan {
  file: string;
  province: string;
  city: string;
  county: string;
  language: string;
  provincePy: string;
  cityPy: string;
  countyPy: string;
  dialectPy: string;
  lines: CountyLine[];
  duplicates: number;
}

export interface PackagePlan {
  counties: CountyPlan[];
  errors: string[];
  ignored: string[];
}

export class PackageError extends Error {}

/** zip 展开成文件列表；其它文件原样返回 */
export function expandUploads(files: PackageFile[]): PackageFile[] {
  const out: PackageFile[] = [];
  for (const f of files) {
    if (f.path.toLowerCase().endsWith('.zip')) {
      let zip: AdmZip;
      try {
        zip = new AdmZip(Buffer.from(f.bytes));
      } catch {
        throw new PackageError(`${f.path} 不是有效的 zip 文件`);
      }
      for (const e of zip.getEntries()) {
        if (e.isDirectory) continue;
        // zip 里的中文文件名可能是 GBK，不影响：我们只认 *_metadata.jsonl，文件名里只有拼音
        out.push({ path: e.entryName, bytes: new Uint8Array(e.getData()) });
      }
    } else if (/\.(7z|rar)$/i.test(f.path)) {
      throw new PackageError(`${f.path}：不支持 7z/rar，请解压后上传整个文件夹，或另存为 zip`);
    } else out.push(f);
  }
  return out;
}

export function parseAliPackage(files: PackageFile[]): PackagePlan {
  const counties: CountyPlan[] = [];
  const errors: string[] = [];
  const ignored: string[] = [];
  const seenCounty = new Map<string, CountyPlan>();
  // 同目录的 xlsx：句子原文 → 参考时长
  const dirOf = (p: string) => p.split(/[\/]/).slice(0, -1).join('/');
  const refByDir = new Map<string, Map<string, number>>();
  for (const f of files) {
    if (!/.xlsx$/i.test(f.path)) continue;
    const m = readRefDurations(f.bytes);
    const d = dirOf(f.path);
    refByDir.set(d, new Map([...(refByDir.get(d) ?? []), ...m]));
  }

  for (const f of files) {
    const name = f.path.split(/[\\/]/).pop() ?? f.path;
    const m = name.match(/^([a-z0-9]+(?:_[a-z0-9]+){1,2})_metadata(?:_[a-z0-9]+)?\.jsonl$/);
    if (!m) {
      if (!name.startsWith('.') && !/.xlsx$/i.test(name)) ignored.push(f.path);
      continue;
    }
    const parts = m[1].split('_');
    const [provincePy, cityPy, countyPy] = parts.length === 3 ? parts : [parts[0], '', parts[1]];
    const text = new TextDecoder('utf-8').decode(f.bytes).replace(/^﻿/, '');
    const lines: CountyLine[] = [];
    let province = '';
    let city = '';
    let county = '';
    let language = '';
    let duplicates = 0;
    const seenText = new Set<string>();
    const refs = refByDir.get(dirOf(f.path));
    const rows = text.split(/\r?\n/);
    rows.forEach((row, i) => {
      if (!row.trim()) return;
      let obj: { segments?: Array<{ raw_transcript?: string; transcript?: string; standardized_text?: string; extra_info?: Record<string, unknown> }> };
      try {
        obj = JSON.parse(row);
      } catch {
        errors.push(`${name} 第 ${i + 1} 行不是合法 JSON`);
        return;
      }
      const seg = obj.segments?.[0];
      const raw = String(seg?.raw_transcript ?? '').trim();
      const std = String(seg?.standardized_text ?? '').trim();
      if (!raw || !std) {
        errors.push(`${name} 第 ${i + 1} 行缺少 raw_transcript 或 standardized_text`);
        return;
      }
      const ex = seg?.extra_info ?? {};
      const p = String(ex['省级'] ?? '').trim();
      const c = String(ex['地级'] ?? '').trim();
      const k = String(ex['区/县级'] ?? ex['县级'] ?? '').trim();
      const lang = String(ex.language ?? '').trim();
      if (!province) [province, city, county, language] = [p, c, k, lang];
      else if (p !== province || k !== county) {
        errors.push(`${name} 第 ${i + 1} 行的地区（${p}${c}${k}）和文件其它行不一致，已跳过`);
        return;
      }
      if (seenText.has(raw)) {
        duplicates++;
        return;
      }
      seenText.add(raw);
      const transcript = String(seg?.transcript ?? raw).trim() || raw;
      // 有 xlsx 用 xlsx 的预估时长，没有就按甲方规则算（普通话汉字数 × 0.25 秒）
      const refSec = refs?.get(raw) ?? refs?.get(transcript) ?? estimateRefSec(std);
      lines.push({ lineNo: i + 1, rawTranscript: raw, transcript, standardizedText: std, refSec, template: obj });
    });
    if (!lines.length) {
      errors.push(`${name} 没有可用的句子`);
      continue;
    }
    if (!province || !county || !language) {
      errors.push(`${name} 的 extra_info 缺少省级/区县级/language`);
      continue;
    }
    // 直辖市：文件名只有两段（shanghai_qingpuqu），市留空
    const cityName = cityPy ? city : '';
    const key = `${province}|${cityName}|${county}`;
    const prev = seenCounty.get(key);
    if (prev) {
      errors.push(`${name} 和 ${prev.file} 是同一个区县，已合并`);
      prev.lines.push(...lines.filter((l) => !prev.lines.some((x) => x.rawTranscript === l.rawTranscript)));
      continue;
    }
    const plan: CountyPlan = {
      file: f.path, province, city: cityName, county, language,
      provincePy, cityPy, countyPy, dialectPy: toPinyin(language), lines, duplicates,
    };
    seenCounty.set(key, plan);
    counties.push(plan);
  }
  if (!counties.length && !errors.length) errors.push('没有找到 *_metadata.jsonl 文件。请上传甲方需求包的整个文件夹或 zip');
  counties.sort((a, b) => `${a.provincePy}${a.cityPy}${a.countyPy}`.localeCompare(`${b.provincePy}${b.cityPy}${b.countyPy}`));
  return { counties, errors, ignored };
}

/** 切任务包：每 size 句一包，最后不足 size 的单独成包 */
export function splitPackages<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
