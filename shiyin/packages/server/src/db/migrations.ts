/**
 * 数据库迁移：按顺序执行，已执行的记在 sy_schema_migrations。只能追加，不能改已发布的迁移。
 *
 * 拾音和标注平台共用一个 SQLite 文件，拾音的表一律加 sy_ 前缀。
 * 账号（users）和操作日志（audit_log）直接用平台的表，拾音只加一张 sy_user_profiles 存角色和兼职档案。
 * sy_001 是从原 PostgreSQL 版（001～006 共 6 个迁移）合并来的最终结构。
 * 时间列存 ISO 8601 UTC 文本，默认值 NOW 与 db/index.ts 的 now() 同一格式；布尔列存 0/1；JSON 列存文本。
 */
import { estimateRefSec } from '../import/refDuration';
import { formatSpeakerCode } from '../speakerCode';
import type { Db, Queryable } from './index';

const NOW = `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

/** sql：按分号拆开逐条执行；run：需要用代码处理的数据迁移（和 sql 在同一个事务里，先 sql 后 run） */
const MIGRATIONS: Array<{ id: string; sql: string; run?: (q: Queryable) => Promise<void> }> = [
  {
    id: 'sy_001_init',
    sql: `
-- 组织：邀请链接 → 兼职注册
create table sy_organizations (
  id integer primary key autoincrement,
  name text not null unique,
  invite_code text not null unique,
  active integer not null default 1,
  created_by integer references users(id),
  created_at text not null default ${NOW}
);

-- 账号和标注平台共用：平台没建表时（单独跑拾音、测试）按平台的原始结构建出来，平台启动时会自己补列
create table if not exists users (
  id integer primary key autoincrement,
  username text unique not null,
  name text not null,
  password_hash text not null,
  platform_role text not null default 'annotator',
  status text not null default 'active',
  created_at text not null
);
create table if not exists audit_log (
  id integer primary key autoincrement,
  actor_id integer,
  action text not null,
  target text not null default '',
  detail text not null default '',
  created_at text not null
);

-- 拾音的账号档案：一个平台账号在拾音里的角色（管理员、质检员、兼职）；兼职的发音人档案也在这里
create table sy_user_profiles (
  id integer primary key references users(id) on delete cascade,
  role text not null check (role in ('admin', 'recorder', 'qc')),
  active integer not null default 1,      -- 拾音里停用（平台账号停用时同样登录不了）
  must_change_password integer not null default 0,
  created_at text not null default ${NOW},
  org_id integer references sy_organizations(id),
  phone text,
  gender text check (gender in ('male', 'female')),
  age integer,
  home_province text,            -- 家乡（区县），据此匹配能接的任务包
  home_city text,
  home_county text,
  loc_lat real,                  -- 定位坐标（选了“定位获取”才有）
  loc_lng real,
  loc_source text,               -- gps / manual
  occupation text,
  long_term_local integer,
  parents_local integer,
  preschool_dialect integer,
  other_dialects integer,
  literate integer,
  consent_version text,
  consent_at text
);
create unique index sy_user_profiles_phone on sy_user_profiles(phone) where phone is not null;

-- 只读视图：平台账号 + 拾音档案，查询照旧写 sy_users；写入分别写 users（用户名、姓名、密码）和 sy_user_profiles
create view sy_users as
  select u.id, u.username, u.name as display_name, u.password_hash, u.status as platform_status,
         p.role, p.active, p.must_change_password, p.created_at, p.org_id, p.phone, p.gender, p.age,
         p.home_province, p.home_city, p.home_county, p.loc_lat, p.loc_lng, p.loc_source, p.occupation,
         p.long_term_local, p.parents_local, p.preschool_dialect, p.other_dialects, p.literate, p.consent_version, p.consent_at
    from sy_user_profiles p join users u on u.id = p.id;

create table sy_sessions (
  token_hash text primary key,
  user_id integer not null references users(id) on delete cascade,
  created_at text not null default ${NOW},
  expires_at text not null,
  user_agent text not null default ''
);
create index sy_sessions_user on sy_sessions(user_id);

-- 台账：一行一个区县
create table sy_regions (
  id integer primary key autoincrement,
  dialect text not null,                 -- 主要方言（中文），写入 extra_info.language
  dialect_py text not null,              -- 主要方言拼音，交付目录名
  area text not null default '',         -- 主要片区，写入 extra_info.area
  province text not null,
  province_py text not null,
  city text not null default '',         -- 直辖市为空
  city_py text not null default '',
  county text not null,
  county_py text not null,
  is_trial integer not null default 0,
  batch text not null default '',
  active integer not null default 1,
  created_at text not null default ${NOW},
  unique (province, city, county)
);

-- 录音员负责的区县（旧的句子池模式）
create table sy_recorder_regions (
  user_id integer not null references users(id) on delete cascade,
  region_id integer not null references sy_regions(id) on delete cascade,
  primary key (user_id, region_id)
);

create table sy_speakers (
  id integer primary key autoincrement,
  region_id integer not null references sy_regions(id),
  code text not null,                    -- spk001，区县内递增
  name_abbr text not null,               -- 姓名缩写或拼音
  gender text not null check (gender in ('male', 'female')),
  age integer not null,
  native_province text not null,
  native_city text not null,
  native_county text not null,
  residence text not null,
  long_term_local integer not null,
  occupation text not null,
  parents_local integer not null,
  preschool_dialect integer not null,
  other_dialects integer not null,
  literate integer not null,
  consent_version text not null,
  consent_at text not null,
  created_by integer references users(id),
  created_at text not null default ${NOW},
  user_id integer references users(id),   -- 众包模式：一个兼职账号在一个区县一个发音人编号
  unique (region_id, code)
);
create unique index sy_speakers_user_region on sy_speakers(user_id, region_id) where user_id is not null;

-- 需求批次：一次导入的阿里需求包
create table sy_batches (
  id integer primary key autoincrement,
  name text not null,
  phase text not null default '试录',
  source_name text not null default '',
  package_size integer not null,
  status text not null default 'draft' check (status in ('draft', 'published', 'closed')),
  created_by integer references users(id),
  created_at text not null default ${NOW}
);

-- 任务包：同一区县每 N 句一个；领取后限时完成（超时释放），提交后管理员审核，通过了才计入实际时长
create table sy_packages (
  id integer primary key autoincrement,
  batch_id integer not null references sy_batches(id) on delete cascade,
  region_id integer not null references sy_regions(id),
  seq integer not null,
  size integer not null,
  status text not null default 'open' check (status in ('open', 'claimed', 'submitted', 'approved')),
  claimed_by integer references users(id),
  claimed_at text,
  submitted_at text,
  deadline_at text,
  reviewed_at text,
  reviewed_by integer references users(id),
  review_note text,
  returned_count integer not null default 0,
  unique (batch_id, region_id, seq)
);
create index sy_packages_open on sy_packages(region_id, status);
create index sy_packages_claimer on sy_packages(claimed_by, status);

-- 句子：一句只录一条有效录音
create table sy_sentences (
  id integer primary key autoincrement,
  region_id integer not null references sy_regions(id),
  seq integer not null,
  text_dialect text not null,            -- raw_transcript
  text_mandarin text not null,           -- standardized_text
  category text not null default 'normal' check (category in ('normal', 'long', 'number', 'proper')),
  status text not null default 'available' check (status in ('available', 'assigned', 'done', 'disabled')),
  assigned_speaker_id integer references sy_speakers(id),
  assigned_user_id integer references users(id),
  lease_until text,
  recording_id text,
  skips integer not null default 0,         -- 被跳过的次数，越多越往后派
  last_skip_speaker_id integer,             -- 最近跳过它的发音人，不再派回给他
  import_batch text not null default '',
  created_at text not null default ${NOW},
  batch_id integer references sy_batches(id) on delete cascade,
  package_id integer references sy_packages(id) on delete cascade,
  line_no integer,            -- 在甲方 jsonl 里的行号
  template text,              -- 甲方原始行（JSON），导出时原样回填
  est_sec real,               -- 甲方给的预估时长，没有则为空
  unique (region_id, seq)
);
create index sy_sentences_pool on sy_sentences(region_id, status, seq);
create unique index sy_sentences_text_per_region on sy_sentences(region_id, text_dialect);
create index sy_sentences_package on sy_sentences(package_id, seq);

create table sy_recordings (
  id text primary key,                   -- 客户端生成的 UUID
  sentence_id integer not null references sy_sentences(id),
  speaker_id integer not null references sy_speakers(id),
  region_id integer not null references sy_regions(id),
  recorder_id integer not null references users(id),
  storage_key text not null,
  sha256 text not null unique,
  bytes integer not null,
  duration_sec real not null,
  voice_sec real not null,
  transcript text not null,
  noise_scene text not null,
  status text not null check (status in ('pending_review', 'machine_failed', 'approved', 'rejected', 'superseded', 'released')),
  client_analysis text not null,
  server_analysis text,
  device text not null,
  client_created_at text not null,
  created_at text not null default ${NOW},
  sample_no integer,                     -- 交付文件名里的 sampleNNN：首次导出时分配，之后固定不变
  forced integer not null default 0,     -- 机检不过、兼职强制提交
  package_id integer references sy_packages(id),
  exported_at text                       -- 最近一次被按批次导出的时间，支持“只导出新增”
);
create index sy_recordings_region on sy_recordings(region_id, created_at);
create index sy_recordings_speaker on sy_recordings(speaker_id);
create unique index sy_recordings_speaker_sample on sy_recordings(speaker_id, sample_no);
create index sy_recordings_package on sy_recordings(package_id);
create index sy_recordings_recorder on sy_recordings(recorder_id, created_at);

-- 导出任务：交付包（delivery）、按批次导出语音包（batch）
create table sy_exports (
  id integer primary key autoincrement,
  status text not null check (status in ('running', 'done', 'failed', 'voided')),
  options text not null,
  region_ids text not null,              -- JSON 数组
  created_by integer not null references users(id),
  created_at text not null default ${NOW},
  finished_at text,
  audio_count integer not null default 0,
  voice_sec real not null default 0,
  bytes real not null default 0,
  progress real not null default 0,
  file_key text,
  report text,
  error text,
  kind text not null default 'delivery',
  batch_id integer references sy_batches(id)
);

-- 交付台账：哪条录音进了哪个交付包。一条录音只能交付一次（作废的包会删掉这里的记录）
create table sy_export_items (
  export_id integer not null references sy_exports(id) on delete cascade,
  recording_id text not null unique references sy_recordings(id),
  path text not null
);
create index sy_export_items_export on sy_export_items(export_id);

-- 按批次导出的台账：作废一次导出时，据此把这些录音的“已导出”退回去
create table sy_batch_export_items (
  export_id integer not null references sy_exports(id) on delete cascade,
  recording_id text not null references sy_recordings(id) on delete cascade,
  primary key (export_id, recording_id)
);
create index sy_batch_export_items_rec on sy_batch_export_items(recording_id);

-- 领取记录：谁在什么时候领了、结果如何（超时、收回、放弃、通过、作废）
create table sy_package_claims (
  id integer primary key autoincrement,
  package_id integer not null references sy_packages(id) on delete cascade,
  user_id integer not null references users(id),
  claimed_at text not null default ${NOW},
  ended_at text,
  outcome text check (outcome in ('approved', 'expired', 'released', 'reclaimed', 'voided'))
);
create index sy_package_claims_pkg on sy_package_claims(package_id);
create index sy_package_claims_user on sy_package_claims(user_id, ended_at);

-- 推到标注平台的录音：每条审核通过的录音对应平台 tasks 表的一条待标注任务（见 labelBridge.ts）
create table sy_label_tasks (
  recording_id text primary key references sy_recordings(id),
  project_id integer not null,           -- 平台 projects.id（一个拾音批次一个项目）
  task_id integer not null,              -- 平台 tasks.id
  synced_at text not null default ${NOW}
);
create index sy_label_tasks_project on sy_label_tasks(project_id);
`,
  },
  {
    id: 'sy_002_package_name_publish_ref',
    sql: `
-- 任务包可以改名（空 = 显示“第 N 包”）；可以只发布部分任务包：兼职只看得到批次已发布、且任务包已发布的包
alter table sy_packages add column name text;
alter table sy_packages add column published integer not null default 0;
-- 已发布 / 已结束批次里的包原来都对兼职可见，保持不变
update sy_packages set published = 1 where batch_id in (select id from sy_batches where status <> 'draft');
-- 参考时长（秒）：甲方需求包 xlsx 里每句的预估时长
alter table sy_sentences add column ref_duration_sec real;
`,
  },  {
    id: 'sy_003_ref_duration_backfill',
    // 以前导入的句子补上参考时长：按甲方规则（普通话汉字数 × 0.25 秒）算，见 import/refDuration.ts
    sql: '',
    run: async (q) => {
      const rows = (await q.query<{ id: number; text_mandarin: string }>('select id, text_mandarin from sy_sentences where ref_duration_sec is null')).rows;
      for (const r of rows) {
        const sec = estimateRefSec(r.text_mandarin);
        if (sec !== null) await q.query('update sy_sentences set ref_duration_sec = $2 where id = $1', [r.id, sec]);
      }
    },
  },
  {
    id: 'sy_004_hot_path_indexes',
    sql: `
-- 按句子查录音（任务包详情的重录次数、按批次统计时长）
create index if not exists sy_recordings_sentence on sy_recordings(sentence_id);
-- 按批次找未分包的句子、按批次统计
create index if not exists sy_sentences_batch_package on sy_sentences(batch_id, package_id);
-- 超时释放：每分钟扫一次录制中且已过期限的任务包
create index if not exists sy_packages_claimed_deadline on sy_packages(deadline_at) where status = 'claimed';
`,
  },
  {
    id: 'sy_005_review_orthography',
    sql: `
-- 审核权限下放：管理员在兼职名单里给兼职开审核权限（管理员、审核员 qc 本来就能审）。账号表是平台的，加在拾音档案上
alter table sy_user_profiles add column can_review integer not null default 0;
-- 视图 sy_users 补上 can_review（SQLite 的视图不能改，只能删了重建；列与 sy_001 相同，最后加 can_review）
drop view if exists sy_users;
create view sy_users as
  select u.id, u.username, u.name as display_name, u.password_hash, u.status as platform_status,
         p.role, p.active, p.must_change_password, p.created_at, p.org_id, p.phone, p.gender, p.age,
         p.home_province, p.home_city, p.home_county, p.loc_lat, p.loc_lng, p.loc_source, p.occupation,
         p.long_term_local, p.parents_local, p.preschool_dialect, p.other_dialects, p.literate, p.consent_version, p.consent_at,
         p.can_review
    from sy_user_profiles p join users u on u.id = p.id;
-- 审核页修改“正确方言文本”（transcript）：记下谁、什么时候改的；甲方原文仍在 sy_sentences.text_dialect
alter table sy_recordings add column transcript_edited_by integer references users(id);
alter table sy_recordings add column transcript_edited_at text;
-- 打回时勾的问题标签（非目标方言、听不清……，JSON 数组文本），兼职端显示退回原因
alter table sy_recordings add column review_tags text;
-- 正字表：按主要方言分组（如 西南官话）；同一词项（concept_no）在不同区县有不同方言词；counties 是 JSON 数组文本
create table if not exists sy_orthography (
  id integer primary key autoincrement,
  dialect text not null,
  concept_no integer,
  phonetic text not null default '',
  word text not null,
  mandarin text not null default '',
  note text not null default '',
  counties text not null default '[]',
  created_by integer references users(id),
  updated_at text not null default ${NOW}
);
create index if not exists sy_orthography_dialect on sy_orthography(dialect);
create index if not exists sy_orthography_dialect_mandarin on sy_orthography(dialect, mandarin);
`,
  },
  {
    id: 'sy_006_global_speaker_code',
    // 发音人编号改为全局唯一、一人一号（原来每个区县从 spk001 起编，一县一人时人人都是 spk001）。
    // 按建档顺序重编：同一兼职的多条发音人记录共用一个号；之后新号取全局最大号 + 1。sample_no 跟着发音人记录走，不受影响
    sql: '',
    run: async (q) => {
      const rows = (await q.query<{ id: number; user_id: number | null }>('select id, user_id from sy_speakers order by created_at, id')).rows;
      // 先改成临时值，避免区县内唯一约束（region_id, code）在重编过程中冲突
      await q.query("update sy_speakers set code = 'tmp' || id");
      const byUser = new Map<number, string>();
      let n = 0;
      for (const r of rows) {
        let code = r.user_id ? byUser.get(r.user_id) : undefined;
        if (!code) {
          code = formatSpeakerCode(++n);
          if (r.user_id) byUser.set(r.user_id, code);
        }
        await q.query('update sy_speakers set code = $2 where id = $1', [r.id, code]);
      }
    },
  },
  {
    id: 'sy_007_export_purge_return_no_deadline',
    sql: `
-- 导出 zip 自动清理（到期、作废）：记下文件被删的时间，导出记录本身保留
alter table sy_exports add column purged_at text;
-- 审核打回的包不再倒计时：等原兼职重录，不会超时释放
update sy_packages set deadline_at = null where status = 'claimed' and returned_count > 0;
`,
  },
  {
    id: 'sy_008_export_oss_upload',
    sql: `
-- 交付包上传到甲方 OSS：状态（running/done/failed）、文件数、已传文件数和字节、目标目录、操作人
alter table sy_exports add column oss_status text;
alter table sy_exports add column oss_total integer;
alter table sy_exports add column oss_done integer;
alter table sy_exports add column oss_bytes integer;
alter table sy_exports add column oss_prefix text;
alter table sy_exports add column oss_error text;
alter table sy_exports add column oss_by integer;
alter table sy_exports add column oss_started_at text;
alter table sy_exports add column oss_finished_at text;
`,
  },
  {
    id: 'sy_009_client_rejections',
    sql: `
-- 甲方按句退回的台账：录音作废、不计时长，句子放进新任务包重录；记下音频编号、兼职、时长、原因，作为扣除时长的依据
create table if not exists sy_client_rejections (
  id integer primary key autoincrement,
  batch_id integer not null references sy_batches(id),
  recording_id text not null unique references sy_recordings(id),
  sentence_id integer not null references sy_sentences(id),
  from_package_id integer references sy_packages(id) on delete set null,
  to_package_id integer references sy_packages(id) on delete set null,
  recorder_id integer references users(id),
  region_id integer references sy_regions(id),
  audio_id text not null,
  text_dialect text,
  duration_sec real not null default 0,
  voice_sec real not null default 0,
  reason text,
  created_by integer references users(id),
  created_at text not null default ${NOW}
);
create index if not exists sy_client_rejections_batch on sy_client_rejections(batch_id);
create index if not exists sy_client_rejections_recorder on sy_client_rejections(recorder_id);
`,
  },
  {
    id: 'sy_010_org_manage',
    sql: `
-- 组织负责人、备注（对账用）
alter table sy_organizations add column leader_name text;
alter table sy_organizations add column leader_phone text;
alter table sy_organizations add column note text;
-- 兼职变动记录：注册、调组织（记下当时的组织名，组织删掉后也能看到）、停用 / 启用、改信息、改家乡、审核权限
create table if not exists sy_worker_changes (
  id integer primary key autoincrement,
  user_id integer not null references users(id),
  kind text not null,
  summary text not null,
  created_by integer references users(id),
  created_at text not null default ${NOW}
);
create index if not exists sy_worker_changes_user on sy_worker_changes(user_id, created_at);
`,
  },
  {
    id: 'sy_011_review_drafts',
    sql: `
-- 审核进度：需重录标记、问题标签、退回备注、听过的句子、看到哪一句。每个包一份，兼职重新提交后（submitted_at 变了）作废
create table if not exists sy_review_drafts (
  package_id integer primary key references sy_packages(id) on delete cascade,
  submitted_at text,
  data text not null,
  updated_by integer references users(id),
  updated_at text not null default ${NOW}
);
`,
  },
];

export async function migrate(db: Db): Promise<string[]> {
  await db.query(`create table if not exists sy_schema_migrations (id text primary key, applied_at text not null default ${NOW})`);
  const done = new Set((await db.query<{ id: string }>('select id from sy_schema_migrations')).rows.map((r) => r.id));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await db.tx(async (q) => {
      for (const stmt of splitSql(m.sql)) await q.query(stmt);
      if (m.run) await m.run(q);
      await q.query('insert into sy_schema_migrations(id) values ($1)', [m.id]);
    });
    applied.push(m.id);
  }
  return applied;
}

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.replace(/--[^\n]*/g, '').trim())
    .filter(Boolean);
}
