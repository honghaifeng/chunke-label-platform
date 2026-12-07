/**
 * 地名、方言名转拼音，用作交付目录名和文件名（见《交付格式》示例：wuyu/shanghai/qingpuqu、guangdong/chaozhou/chaoanxian）。
 * 规则：省、市去掉行政后缀（上海市 → shanghai，潮州市 → chaozhou）；区县保留后缀（青浦区 → qingpuqu，赵县 → zhaoxian）；
 * 方言名整体转（吴语 → wuyu）。多音字地名靠修正表，含多音字的标记为“建议核对”，管理员可手改。
 */
import { pinyin } from 'pinyin-pro';

/** 常见多音字地名修正（拼音库会读错的） */
const OVERRIDES: Record<string, string> = {
  单县: 'shanxian', 乐亭县: 'laotingxian', 乐亭: 'laoting', 六安: 'luan', 六合区: 'luhequ', 洪洞县: 'hongtongxian',
  铅山县: 'yanshanxian', 蔚县: 'yuxian', 尉犁县: 'yulixian', 番禺区: 'panyuqu', 莘县: 'shenxian', 东阿县: 'dongexian',
  解州: 'xiezhou', 涡阳县: 'guoyangxian', 枞阳县: 'zongyangxian', 黟县: 'yixian', 歙县: 'shexian', 筠连县: 'junlianxian',
  犍为县: 'qianweixian', 濮阳: 'puyang', 濮阳县: 'puyangxian', 冼村: 'xiancun', 大城县: 'dachengxian', 盱眙县: 'xuyixian',
  阆中市: 'langzhongshi', 长汀县: 'changtingxian', 都昌县: 'duchangxian', 都安瑶族自治县: 'duanyaozuzizhixian',
};

/** 地名里出现这些字时，拼音可能读错，提示管理员核对 */
// 只放地名里确实容易读错的字；区、长、重这类拼音库在地名里能读对的不放，否则几乎每个区县都要核对
const POLYPHONIC = '乐单六洞铅蔚尉番莘阿解涡枞筠犍濮都曲暨牟覃仇查郫邛';

const PROVINCE_SUFFIX = /(省|市|特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区)$/u;
const CITY_SUFFIX = /(市|地区|盟|[^\s]{1,8}?自治州)$/u;

export function toPinyin(text: string): string {
  const t = text.trim();
  if (OVERRIDES[t]) return OVERRIDES[t];
  return pinyin(t, { toneType: 'none', type: 'array', v: true, nonZh: 'consecutive' })
    .join('')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function provincePinyin(name: string): string {
  return toPinyin(name.trim().replace(PROVINCE_SUFFIX, ''));
}

export function cityPinyin(name: string): string {
  const t = name.trim();
  // 自治州只取州名前的地名：恩施土家族苗族自治州 → enshi
  const m = t.match(/^(.{2,4}?)(?:[^\s]*族)*自治州$/u);
  return toPinyin(m ? m[1] : t.replace(CITY_SUFFIX, ''));
}

export function countyPinyin(name: string): string {
  return toPinyin(name);
}

export function needsReview(...names: string[]): boolean {
  return names.some((n) => !OVERRIDES[n.trim()] && Array.from(n).some((c) => POLYPHONIC.includes(c)));
}

export const MUNICIPALITIES = ['北京', '上海', '天津', '重庆'];

export function isMunicipality(province: string): boolean {
  const p = province.trim().replace(/市$/, '');
  return MUNICIPALITIES.includes(p);
}
