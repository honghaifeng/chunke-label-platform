# 供应商工作台原型 · 后端对接映射方案

- 前端原型：`prototype/vendor-workspace/`（Vue 3 + Vite，当前全部使用 `src/mock` 内存数据）
- 目标后端：`app/`（FastAPI + SQLite，春科数据标注平台 v4）
- 目标：保留原型页面与交互，把数据层替换为后端 API；不改动原有平台页面与既有表语义。

> 本文是实施依据。字段命名以后端 snake_case 为准，前端在 API 层做 camelCase 转换。

---

## 1. 总体结论

| 类别 | 数量 | 说明 |
|---|---|---|
| 可直接复用 | 12 类实体 | 组织、团队、成员、项目、任务、标注、质检、返修、验收、邀请、权限、考试、媒资 |
| 需补字段 | 4 张表 | `users`、`orgs`、`projects`、`tasks` |
| 需新增表 | 4 张 | `annotation_segments`、`segment_qc_records`、`delivery_batches`、`delivery_nodes` |
| 需前端改造 | 全部页面 | `src/mock` → `src/api`，字段与状态做适配 |

---

## 2. 实体映射

### 2.1 组织

| 原型字段 | 后端 | 处理 |
|---|---|---|
| `Org.code` | `orgs.code` | 直接映射，注意 `tenant_id + code` 唯一 |
| `Org.name` | `orgs.name` | 直接映射 |
| `Org.role` | 成员角色（`users.platform_role` / `tenant_members.member_role`） | 接口层计算 |
| `Org.vendor` | **无** | 新增 `orgs.org_type TEXT DEFAULT 'vendor'` |
| `Org.members` | `COUNT(tenant_members)` | 聚合查询 |
| 子组织 | `orgs.parent_id` | 直接支持 |
| 部门 | **无独立表** | 第一阶段复用 `teams`，后续再评估 `departments` |

### 2.2 成员

| 原型字段 | 后端 `users` | 处理 |
|---|---|---|
| `id` | `id` | 直接映射 |
| `name` | `name` | 直接映射 |
| `account` | `username` | 直接映射 |
| `phone` | **无** | 新增 `users.phone TEXT DEFAULT ''` |
| `role` | `platform_role` | 枚举映射 |
| `orgRole` | `tenant_members.member_role` | 直接映射 |
| `dept` | `teams.name` | 通过 `team_members` 关联 |
| `subOrg` | `orgs.name`（`parent_id` 子级） | 关联查询 |
| `status` | `users.status`（active/disabled） | 映射为 活跃/停用 |
| `joinedAt` | `users.created_at` | 直接映射 |
| `tasks` | `COUNT(tasks.assignee_id)` | 聚合查询 |
| `recording` | **无** | 第一阶段返回“暂无录音累计” |

### 2.3 项目

| 原型字段 | 后端 `projects` | 处理 |
|---|---|---|
| `id` / `code` / `name` | 同名字段 | 直接映射 |
| `type` | `modality` | `audio` → 长音频拉框 |
| `lang` | **无** | 新增 `projects.lang TEXT DEFAULT '普通话'` |
| `status` | `status` | active/archived → 进行中/已结束 |
| `targetHours` | **无** | 新增 `projects.target_hours REAL DEFAULT 0` |
| `allocatedHours` | **无** | 新增 `projects.allocated_hours REAL DEFAULT 0` |
| `planHours` / `planAssigned` | **无** | 新增 `plan_hours REAL` / `plan_assigned REAL` |
| `owner` | `owner_id → users.name` | JOIN |
| `subOrgs` | **无分配表** | 第一阶段返回空数组，后续补 `project_sub_orgs` |
| `counts` | `tasks` 聚合 | `GROUP BY status` |

### 2.4 任务

| 原型字段 | 后端 `tasks` | 处理 |
|---|---|---|
| `id` | 自增 `id` | 前端改用后端 ID；新增 `external_id` 保存钉钉任务号 |
| `projectId` | `project_id` | 直接映射 |
| `duration` | `duration` | 直接映射 |
| `status` | `status` | 枚举映射见 3.1 |
| `assignee` | `assignee_id → users.name` | JOIN |
| `qcNode` | **无** | 新增 `tasks.qc_node TEXT DEFAULT ''` |
| `submittedAt` / `updatedAt` | `updated_at` | 直接映射 |
| `rework` | `rework_count > 0` | 计算 |
| `segments` | **无独立表** | 新增 `annotation_segments`，见 2.5 |

### 2.5 长音频分段（核心新增）

新增表 `annotation_segments`，与 `annotations` 一对一（一个标注版本一份分段）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | 分段 ID |
| `task_id` | INTEGER | 任务 |
| `annotation_id` | INTEGER | 所属标注记录 |
| `idx` | INTEGER | 序号（从 1 开始） |
| `start` / `end` | REAL | 秒 |
| `speaker` | TEXT | 说话人 |
| `text` | TEXT | 转写文本 |
| `status` | TEXT | pending/draft/done/passed/rejected |
| `qc_note` | TEXT | 质检意见 |
| `easy` | INTEGER | 是否易标注 |
| `created_at` / `updated_at` | TEXT | 时间 |

分段级质检记录新增表 `segment_qc_records`：`segment_id`、`task_id`、`reviewer_id`、`result`(passed/rejected)、`reason`、`comment`、`created_at`。

### 2.6 质检 / 返修

| 原型 | 后端 | 处理 |
|---|---|---|
| 任务级质检结果 | `qc_records` | 直接映射 |
| 逐框通过/驳回 | **无** | `segment_qc_records` |
| 驳回错误类型 | `flow.ERROR_TYPES`(漏标/错标/框选偏差/标签错误/属性错误/其他) | 直接复用，前端下拉改用此枚举 |
| 返修原因 / 次数 | `rework_events.reason` / `tasks.rework_count` | 直接映射 |
| 返修方式（单条/整体） | `rework_events.scope`(item/package) | 枚举映射 |
| 质检节点 | **无** | `tasks.qc_node` |
| 质检员 | `tasks.reviewer_id` | 直接映射 |

### 2.7 交付

| 原型 | 后端 | 处理 |
|---|---|---|
| `Batch.id` | **无** | 新增 `delivery_batches.code` |
| `Batch.name` | **无** | `delivery_batches.name` |
| `Batch.tasks` / `hours` | **无** | `delivery_batches.task_count` / `hours` |
| `Batch.status` | **无** | `status`：pending/submitted/accepting/rejected/accepted |
| `Batch.acceptor` | `acceptor_id` | JOIN 用户 |
| 验收节点 | **无** | 新增 `delivery_nodes`（batch_id、project_id、name、task_count、hours、accuracy、cer、status、acceptor、created_at） |
| 任务级验收 | `acceptance_records` | 保留，不与批次混用 |

### 2.8 错题 / 配置 / 其他

| 原型 | 后端现状 | 阶段 |
|---|---|---|
| 错题内容 | `issues` 可承载 | P1：补学习状态 / 广场聚合 |
| 邀请 + 审批 | `invitations.mode=direct/approval` | 直接支持 |
| 权限矩阵 | `role_permissions` + `custom_roles` | 直接支持 |
| 考试 | `exam_papers` / `exam_records` / `projects.require_exam` | 直接支持 |
| 项目配置 | `projects.label_config`(JSON) | 直接支持 |
| 快捷工具 / 台本评审 | 无 | P2 |
| 统计 | `/api/stats` 已有基础口径 | P2 补供应商维度 |

---

## 3. 枚举与 ID 映射

### 3.1 任务状态

| 原型 | 后端 | 说明 |
|---|---|---|
| 待领取 | `pending` 且 `assignee_id IS NULL` | 任务池 |
| 标注中 | `annotating` | |
| 待质检 | `submitted` | |
| 质检中 | `review` | |
| 已通过 | `review_done` / `done` | 质检通过→`review_done`，验收通过→`done` |
| 已退回 | `annotating` 且 `rework_count > 0` | 不新增状态，沿用现有状态机 |

> 前端需补「待验收 / 已完成」两个展示态，避免把 `review_done` 误显示为「已通过」。

### 3.2 ID 与人员

- 任务对外仍展示钉钉号时，使用 `tasks.external_id`；内部关联一律用自增 `id`。
- 原型用姓名引用人员，接口层统一输出 `{id, name}`，前端保存 `assignee_id`。
- 时间统一 `YYYY-MM-DD HH:MM:SS`，接口返回 `updated_at` 供前端格式化。

---

## 4. 数据库迁移（P0）

新增表与字段均走幂等迁移，老库启动自动升级，不破坏现有数据：

```sql
ALTER TABLE users ADD COLUMN phone TEXT NOT NULL DEFAULT '';
ALTER TABLE orgs ADD COLUMN org_type TEXT NOT NULL DEFAULT 'vendor';
ALTER TABLE projects ADD COLUMN lang TEXT NOT NULL DEFAULT '普通话';
ALTER TABLE projects ADD COLUMN target_hours REAL NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN allocated_hours REAL NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN plan_hours REAL NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN plan_assigned REAL NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN external_id TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN qc_node TEXT NOT NULL DEFAULT '';
```

```sql
CREATE TABLE IF NOT EXISTS annotation_segments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  annotation_id INTEGER NOT NULL,
  idx INTEGER NOT NULL DEFAULT 0,
  start REAL NOT NULL DEFAULT 0,
  end REAL NOT NULL DEFAULT 0,
  speaker TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  qc_note TEXT NOT NULL DEFAULT '',
  easy INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_segments_task ON annotation_segments(task_id, annotation_id);

CREATE TABLE IF NOT EXISTS segment_qc_records(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  segment_id INTEGER NOT NULL,
  task_id INTEGER NOT NULL,
  reviewer_id INTEGER NOT NULL,
  result TEXT NOT NULL DEFAULT 'passed',
  reason TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_seg_qc_task ON segment_qc_records(task_id);

CREATE TABLE IF NOT EXISTS delivery_batches(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  task_count INTEGER NOT NULL DEFAULT 0,
  hours REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  acceptor_id INTEGER,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, code)
);

CREATE TABLE IF NOT EXISTS delivery_nodes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER,
  project_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  task_count INTEGER NOT NULL DEFAULT 0,
  hours REAL NOT NULL DEFAULT 0,
  accuracy REAL NOT NULL DEFAULT 0,
  cer REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  acceptor TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
```

兼容回填：启动时把 `annotations.payload.segments` 同步到 `annotation_segments`（只对缺失分段的标注执行一次），保证旧数据可读。

---

## 5. 接口清单（P0）

新增 `app/vendor.py`（`APIRouter`），在 `app/main.py` 注册，前缀 `/api/vendor`。鉴权复用 `auth.current_user`，状态流转复用 `flow.transition`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/vendor/overview` | 当前用户、组织、待办计数 |
| GET | `/api/vendor/projects` | 项目列表（含 counts） |
| GET | `/api/vendor/projects/{pid}` | 项目详情 |
| GET | `/api/vendor/projects/{pid}/members` | 项目成员（复用现有查询） |
| GET | `/api/vendor/projects/{pid}/tasks?status=&scope=mine|pool` | 任务列表 |
| POST | `/api/vendor/tasks/{tid}/claim` | 领取任务（pending + 无负责人） |
| GET | `/api/vendor/tasks/{tid}/annotation` | 标注详情（任务 + 分段） |
| PUT | `/api/vendor/tasks/{tid}/annotation` | 保存草稿（全量替换分段） |
| POST | `/api/vendor/tasks/{tid}/annotation/submit` | 提交标注 → `submitted` |
| GET | `/api/vendor/projects/{pid}/qc-queue` | 待质检队列 |
| POST | `/api/vendor/segments/{sid}/qc` | 分段通过/驳回 |
| POST | `/api/vendor/tasks/{tid}/qc/submit` | 提交质检 → `review_done` 或退回 |
| GET | `/api/vendor/projects/{pid}/deliveries` | 交付批次 + 节点 |
| POST | `/api/vendor/delivery-batches/{bid}/submit` | 提交批次验收 |
| GET | `/api/vendor/projects/{pid}/stats` | 供应商口径统计 |

### 5.1 标注响应示例

```json
{
  "task": {"id": 12, "externalId": "11074116", "projectId": 1, "duration": 731,
           "status": "annotating", "assignee": {"id": 5, "name": "泽漆"}, "qcNode": "杭州春客"},
  "segments": [
    {"id": 101, "idx": 1, "start": 0.03, "end": 2.55, "speaker": "坐席",
     "text": "您好…", "status": "done", "qcNote": "", "easy": true}
  ]
}
```

### 5.2 保存草稿请求示例

```json
{
  "version": 1,
  "segments": [
    {"idx": 1, "start": 0.03, "end": 2.55, "speaker": "坐席", "text": "您好…", "status": "done", "easy": true}
  ]
}
```

保存逻辑：`annotations.payload.segments` 与 `annotation_segments` 同步写入；`annotations.status='draft'`，任务保持 `annotating`。

### 5.3 质检提交规则

- 全部 `passed` → 任务 `review_done`，写 `qc_records(result='pass')`；
- 存在 `rejected` → 任务回到 `annotating`，`rework_count+1`，写 `rework_events(scope='item', reason=首个驳回原因)`；
- 每次逐框操作写 `segment_qc_records`，并更新 `annotation_segments.status/qc_note`。

---

## 6. 前端改造（P1）

1. 新增 `src/api/client.ts`：`fetch` 封装、错误提示、登录态（复用后端会话 Cookie）。
2. 新增 `src/api/vendor.ts`：按上表定义方法，返回类型复用 `src/mock/types.ts` 并补充 `id/name` 结构。
3. 页面逐个替换 `db.*`：优先顺序为登录 → 项目 → 任务 → 标注编辑器 → 质检编辑器 → 工作台。
4. ~~`src/mock` 保留为离线演示模式~~：P3 已按验收要求彻底删除 `src/mock` 与 `VITE_USE_MOCK` 双轨，页面全部直连 `/api/vendor`。

---

## 7. 阶段计划与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 迁移 + `app/vendor.py` + 核心接口 | 启动自动建表；接口 curl 通过；老数据可读 |
| P1 | 返修 / 交付 / 成员 / 邀请 / 权限 | 页面对应接口可读写 |
| P2 | 统计 / 错题 / 配置 / 考试 / 台本评审 | 全页面无 mock 依赖 |
| P3 | 前端全量替换 + 回归 | 47 路由无 mock 残留，构建通过 |

> **P3 执行结果（2026-11-30）**：已通过。47 个路由页面 0 mock 残留（`npm run audit:routes`），`vue-tsc --noEmit` 与 `vite build` 通过。P0 完成、P1 基本完成、P2 除快捷工具外完成；差距与遗留项见 [vendor-workspace-roadmap.md](vendor-workspace-roadmap.md)。
>
> **P4 执行结果（2026-11-30）**：G1 子组织分配、G2 部门 CRUD/成员移动、G3 快捷工具、G6 成员增删、G7 批次新建、G8 录音累计、G9 交付节点验收员均已闭环；新增 `project_sub_orgs`、`quick_tools` 表与 `delivery_nodes.acceptor_id` 列。回归脚本 `scripts/test_vendor_p4.py` 全绿。G4/G5 已于同日补齐真实接口（组织设置/服务商/合作申请/我的标注/审核工作台/AI 质检/录音上传，v12 迁移与新增 `/api/vendor` 接口）；仅剩 G10（浏览器 E2E）待办。

---

## 8. 风险与约束

- 现有 `tasks.status` 状态机不可绕过，所有流转必须走 `flow.transition`。
- 新增字段只加不改，避免影响既有平台页面与开放 API。
- 分段表与 `annotations.payload` 双写期间，以 `annotation_segments` 为准，`payload` 保留用于导出与旧接口兼容。
- 组织编码存在 `tenant_id + code` 唯一约束，导入钉钉组织编码前需先确定租户。
