/**
 * 导出模板。默认值严格按《千城方言数据交付格式-外发》；凡是文档里有歧义、或试录阶段可能被甲方要求调整的，都做成可配置。
 */

export interface ExportOptions {
  /** source_ 后面的供应商拼音 */
  supplier: string;
  /** 一级目录：试录 / 正式 */
  phase: '试录' | '正式';
  /** 日期分区 ds_YYYYMMDD */
  dsDate: string;
  /** metadata 文件名后缀：默认无（省_市_区县_metadata.jsonl）；测试阶段对接人曾要求 _train */
  metaSuffix: string;
  /** wav 文件名是否带方言前缀（文档两个示例不一致，默认不带） */
  wavDialectPrefix: boolean;
  /**
   * 时间戳口径：
   * voice = start/end 卡在语音起止（文档：duration = end_time - start_time = 有效时长，结算按有效发音起止）；
   * file = 整个文件（start=0，end=文件时长）
   */
  timing: 'voice' | 'file';
  /** speaker_id 用大写 SPK001（文档 metadata 示例）还是与文件名一致的 spk001 */
  speakerIdUpper: boolean;
  /** “有噪音”的录音在 extra_info.噪音场景 里写什么（安静的写“无”） */
  noisyLabel: string;
  /** 附带发音人信息表（其它文件/发音人信息.xlsx）。默认不带，甲方要求时打开 */
  speakerSheet: boolean;
  /** 包含还没质检、只过了机检的录音（质检功能上线前需要打开） */
  includeUnreviewed: boolean;
}

export function defaultExportOptions(now = new Date()): ExportOptions {
  const d = new Date(now.getTime() + 8 * 3600_000); // 北京时间
  return {
    supplier: '',
    phase: '试录',
    dsDate: d.toISOString().slice(0, 10).replace(/-/g, ''),
    metaSuffix: '',
    wavDialectPrefix: false,
    timing: 'voice',
    speakerIdUpper: true,
    noisyLabel: '有噪音',
    speakerSheet: false,
    includeUnreviewed: true,
  };
}

/** 校验并补全；返回错误信息或规范化后的选项 */
export function normalizeOptions(raw: Partial<ExportOptions> | undefined): { error: string } | { options: ExportOptions } {
  const o = { ...defaultExportOptions(), ...(raw ?? {}) };
  o.supplier = String(o.supplier ?? '').trim();
  if (!/^[a-z0-9]{1,40}$/.test(o.supplier)) return { error: '供应商拼音只能是小写字母和数字（如 hangzhouchunke）' };
  if (o.phase !== '试录' && o.phase !== '正式') return { error: '阶段只能是“试录”或“正式”' };
  if (!/^\d{8}(_[1-9]\d{0,2})?$/.test(o.dsDate)) return { error: '日期分区格式为 YYYYMMDD，返修提交写 YYYYMMDD_N' };
  if (!/^[_a-z0-9]{0,20}$/.test(o.metaSuffix)) return { error: 'metadata 后缀只能是小写字母、数字和下划线，如 _train' };
  if (o.timing !== 'voice' && o.timing !== 'file') return { error: '时间戳口径不正确' };
  o.noisyLabel = String(o.noisyLabel ?? '').trim();
  if (!o.noisyLabel || o.noisyLabel.length > 20) return { error: '请填写“有噪音”录音的噪音场景名称' };
  return { options: { ...o, wavDialectPrefix: !!o.wavDialectPrefix, speakerIdUpper: !!o.speakerIdUpper, speakerSheet: !!o.speakerSheet, includeUnreviewed: !!o.includeUnreviewed } };
}
