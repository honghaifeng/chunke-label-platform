/**
 * 内部明细 Excel（自己核对、结算用，不进交付包、不交给甲方）：
 *   第一页“录音明细”：本批次所有有效录音（待审核 + 已通过）：音频编号（导出过的才有）、区县、任务包、句子、兼职、组织、
 *     发音人、时长、强制提交、机检问题、噪音场景、审核状态、录制 / 首次导出时间；
 *   第二页“发音人信息”：与交付包里的发音人信息表同样的列，加上对应兼职、本批次条数和有效时长。
 */
import ExcelJS from 'exceljs';
import type { Analysis } from '@shiyin/shared';
import type { Queryable } from '../db';
import { countyBase, type RegionPy } from './datasetInfo';
import { speakerSheetRow } from './plan';

type Row = RegionPy & {
  sample_no: number | null; speaker_id: number; transcript: string; noise_scene: string; forced: boolean | number; status: string;
  duration_sec: number | null; voice_sec: number; server_analysis: Analysis | string | null; created_at: Date | string; exported_at: Date | string | null;
  line_no: number | null; seq: number; package_seq: number; package_name: string | null; package_status: string;
  sp_code: string; gender: string; age: number; name_abbr: string; native_province: string; native_city: string; native_county: string;
  worker_id: number; worker_name: string; org_name: string | null;
  province: string; city: string; county: string;
};

const PKG_STATUS: Record<string, string> = { open: '待领取', claimed: '录制中', submitted: '待审核', approved: '已通过' };
const REC_STATUS: Record<string, string> = { pending_review: '待审核', approved: '已通过' };
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const pad3 = (n: number) => String(n).padStart(3, '0');
const bj = (d: Date | string | null) => (d ? new Date(d).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '');

export async function internalDetailWorkbook(db: Queryable, batchId: number, regionIds: number[]) {
  const rows = (await db.query<Row>(
    `select c.sample_no, c.speaker_id, c.transcript, c.noise_scene, c.forced, c.status, c.duration_sec, c.voice_sec, c.server_analysis,
            c.created_at, c.exported_at, s.line_no, s.seq, k.seq as package_seq, k.name as package_name, k.status as package_status,
            p.code as sp_code, p.gender, p.age, p.name_abbr, p.native_province, p.native_city, p.native_county,
            u.id as worker_id, u.display_name as worker_name, o.name as org_name,
            g.dialect, g.dialect_py, g.province, g.province_py, g.city, g.city_py, g.county, g.county_py
       from sy_recordings c
       join sy_sentences s on s.id = c.sentence_id and s.recording_id = c.id
       join sy_packages k on k.id = s.package_id
       join sy_speakers p on p.id = c.speaker_id
       join sy_users u on u.id = c.recorder_id
       left join sy_organizations o on o.id = u.org_id
       join sy_regions g on g.id = c.region_id
      where s.batch_id = $1 and c.status in ('pending_review', 'approved') and (json_array_length($2) = 0 or c.region_id in (select value from json_each($2)))
      order by g.dialect_py, g.province_py, g.city_py, g.county_py, k.seq, s.seq`,
    [batchId, JSON.stringify(regionIds)],
  )).rows;

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('录音明细');
  ws.addRow([
    '音频编号（导出过的才有）', '省', '市', '区县', '任务包', '任务包状态', '句子序号', '方言文本', '兼职ID', '兼职姓名', '组织',
    '发音人', '性别', '年龄', '录音时长(秒)', '有效时长(秒)', '强制提交', '机检问题', '噪音场景', '审核状态', '录制时间', '首次导出时间',
  ]);
  const speakers = new Map<number, { row: Row; n: number; voice: number }>();
  for (const r of rows) {
    const a = typeof r.server_analysis === 'string' ? (JSON.parse(r.server_analysis) as Analysis) : r.server_analysis;
    const blocks = (a?.issues ?? []).filter((i) => i.level === 'block').map((i) => i.message).join('；');
    ws.addRow([
      r.sample_no != null ? `${countyBase(r)}_${r.sp_code}_sample${pad3(r.sample_no)}` : '',
      r.province, r.city, r.county, r.package_name || `第${r.package_seq}包`, PKG_STATUS[r.package_status] ?? r.package_status,
      r.line_no ?? r.seq, r.transcript, r.worker_id, r.worker_name, r.org_name ?? '',
      r.sp_code, r.gender === 'male' ? '男' : '女', r.age, r3(Number(r.duration_sec ?? a?.durationSec ?? 0)), r3(Number(r.voice_sec)),
      r.forced ? '是' : '', blocks, r.noise_scene, REC_STATUS[r.status] ?? r.status, bj(r.created_at), bj(r.exported_at),
    ]);
    const sp = speakers.get(r.speaker_id) ?? { row: r, n: 0, voice: 0 };
    sp.n++;
    sp.voice += Number(r.voice_sec);
    speakers.set(r.speaker_id, sp);
  }
  ws.columns.forEach((c, i) => (c.width = [36, 8, 10, 10, 10, 8, 8, 28, 8, 10, 12, 8, 6, 6, 10, 10, 8, 24, 8, 8, 18, 18][i] ?? 12));
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  const sp = wb.addWorksheet('发音人信息');
  sp.addRow(['区县目录', '发音人编号', '姓名缩写', '性别', '年龄', '籍贯省', '籍贯市', '籍贯区县', '兼职ID', '兼职姓名', '本批次条数', '本批次有效时长(秒)']);
  for (const { row, n, voice } of speakers.values()) {
    sp.addRow([...Object.values(speakerSheetRow(row, false)), row.worker_id, row.worker_name, n, r3(voice)]);
  }
  sp.columns.forEach((c) => (c.width = 14));
  sp.views = [{ state: 'frozen', ySplit: 1 }];

  const rej = (await db.query<Record<string, any>>(
    `select r.audio_id, g.province, g.city, g.county, fk.seq as from_seq, fk.name as from_name, tk.seq as to_seq, tk.name as to_name,
            r.text_dialect, r.recorder_id, w.display_name as worker_name, r.duration_sec, r.voice_sec, r.reason, r.created_at, cu.display_name as by
       from sy_client_rejections r
       left join sy_regions g on g.id = r.region_id left join sy_users w on w.id = r.recorder_id left join sy_users cu on cu.id = r.created_by
       left join sy_packages fk on fk.id = r.from_package_id left join sy_packages tk on tk.id = r.to_package_id
      where r.batch_id = $1 and (json_array_length($2) = 0 or r.region_id in (select value from json_each($2)))
      order by r.created_at, r.id`,
    [batchId, regionIds],
  )).rows;
  if (rej.length) {
    const rs = wb.addWorksheet('甲方退回');
    rs.addRow(['音频编号', '省', '市', '区县', '原任务包', '重录任务包', '方言文本', '兼职ID', '兼职姓名', '录音时长(秒)', '有效时长(秒)', '退回原因', '退回时间', '操作人']);
    for (const x of rej) {
      rs.addRow([x.audio_id, x.province, x.city, x.county, x.from_name || (x.from_seq != null ? `第${x.from_seq}包` : ''), x.to_name || (x.to_seq != null ? `第${x.to_seq}包` : ''),
        x.text_dialect, x.recorder_id, x.worker_name, r3(Number(x.duration_sec)), r3(Number(x.voice_sec)), x.reason, bj(x.created_at), x.by]);
    }
    rs.columns.forEach((c, i) => (c.width = [36, 8, 10, 10, 12, 14, 28, 8, 10, 10, 10, 30, 18, 10][i] ?? 12));
    rs.views = [{ state: 'frozen', ySplit: 1 }];
  }

  return { buf: Buffer.from(await wb.xlsx.writeBuffer()), rows: rows.length };
}
