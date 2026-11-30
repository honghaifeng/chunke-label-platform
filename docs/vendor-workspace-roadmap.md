# 供应商工作台 · P3 进展与路线图

- 日期：2026-11-30
- 依据：`docs/vendor-workspace-backend-mapping.md` 第 7 节
- 前端：`prototype/vendor-workspace/`（Vue 3 + Vite）
- 后端：`app/vendor.py`（FastAPI，前缀 `/api/vendor`）
- 结论：**P3 验收通过**——47 个路由页面 0 mock 残留，`vite build` 与 `vue-tsc --noEmit` 均通过；P0 完成、P1 基本完成、P2 除「快捷工具」外完成。
- **P4 进展（2026-11-30）**：G1/G2/G3/G6/G7/G8/G9 已闭环；G4/G5 已于同日补齐真实接口，仅剩 G10（浏览器 E2E）。

---

## 1. P0–P2 核对结论

### 1.1 总表

| 阶段 | 第 7 节定义 | 判定 | 说明 |
|---|---|---|---|
| P0 | 迁移 + `app/vendor.py` + 核心接口 | ✅ 完成 | 9 个新增字段、4 张新增表、45 个 `/api/vendor` 接口；老库启动自动升级；旧 `annotations.payload.segments` 回填 `annotation_segments` |
| P1 | 返修 / 交付 / 成员 / 邀请 / 权限 | 🟡 基本完成 | 后端接口齐全且回归通过；前端「交付批次新建」「成员新增/删除」入口缺失（见 G6/G7） |
| P2 | 统计 / 错题 / 配置 / 考试 / 台本评审 | 🟡 部分完成 | 统计、错题、配置、考试、台本评审已完成；**快捷工具没有后端实现**（见 G3） |
| P3 | 前端全量替换 + 回归 | ✅ 完成 | 47 路由无 mock 残留；类型检查、构建、接口回归均通过 |

### 1.2 P0 证据

- 迁移字段全部存在：`users.phone`、`orgs.org_type`、`projects.lang/target_hours/allocated_hours/plan_hours/plan_assigned`、`tasks.external_id/qc_node`。
- 新增表全部存在：`annotation_segments`、`segment_qc_records`、`delivery_batches`、`delivery_nodes`，并带索引。
- 幂等回填已验证：`annotations.payload` 中带 `segments` 且尚无分段记录的标注数量为 **0**，`annotation_segments` 共 25 条；重复启动不产生重复数据。
- 核心接口 16 个（§5 清单）全部 200 通过，包括标注草稿保存、提交、逐段质检、质检提交、交付提交。

### 1.3 P1 证据

- 返修：`GET /projects/{pid}/rework-events`、`POST /rework/{tid}/assign`；驳回后 `rework_count+1`、写 `rework_events(scope=item)`。
- 交付：批次与节点创建、`/delivery-batches/{bid}/submit`、`/deliveries/{bid}/accept` 全链路回归通过。
- 成员：组织成员增/改/删、项目成员增/改/删全部回归通过。
- 邀请：创建（direct/approval）、待审批列表、审批决定全链路通过。
- 权限：34 个权限点 × 5 个供应商角色，矩阵读取与保存通过。

### 1.4 P2 证据

- 统计：`/stats/my`、`/stats/org`、`/projects/{pid}/quality`、`/projects/{pid}/stats` 均返回完整结构（趋势 7 天、人员排行、漏斗）。
- 错题：`/mistakes` 聚合与 `/mistakes/{qid}/learn` 学习状态接口存在；当前库无错题数据，页面为空态。
- 配置：`/projects/{pid}/config` 读取 13 个候选无效原因，保存后再次读取已持久化。
- 考试：试卷读取、提交、判分（100 分通过）通过。
- 台本评审：列表、分配、审批通过。
- **快捷工具：无后端表/接口**，前端仍是本地内存增删。

### 1.5 差距清单（进入遗留项）

| 编号 | 差距 | 影响 | 建议阶段 |
|---|---|---|---|
| G1 | 无 `project_sub_orgs` 分配表，项目 `subOrgs` 恒为空 | 「任务分配」页只读空态，无法真正转分配 | ✅ P4 已闭环 |
| G2 | 部门复用 `teams`，但 `/api/vendor` 无部门/团队 CRUD | 「部门管理」仅按成员 `dept` 聚合展示，新建仅本地 | ✅ P4 已闭环 |
| G3 | 快捷工具无后端 | P2 承诺项未闭环，刷新即丢失 | ✅ P4 已闭环 |
| G4 | 组织设置、服务商、合作申请无 `/api/vendor` 接口 | 三个页面保留静态占位 | ✅ P4 已闭环 |
| G5 | 标注历史、审核工作台、AI 质检、录音上传无供应商侧接口 | 页面为空态/静态占位 | ✅ P4 已闭环 |
| G6 | 成员管理页只有启停，没有新增/删除入口（后端已支持） | 运营需绕到邀请流程 | ✅ P4 已闭环 |
| G7 | 交付工作台只能新建节点，不能新建批次（后端已支持） | 批次需先由接口/其他入口创建 | ✅ P4 已闭环 |
| G8 | 成员录音累计恒为「暂无录音累计」 | §2.2 已知限制 | ✅ P4 已闭环 |
| G9 | 交付节点 `acceptor` 为文本，未关联用户 | 无法按验收员统计 | ✅ P4 已闭环 |
| G10 | 未接入浏览器级 E2E | 回归依赖类型检查、构建、路由静态审计与接口回归 | P4（遗留） |

---

## 2. P3 前端全量替换

### 2.1 47 路由口径

`scripts/audit-routes.mjs` 的口径：取 `src/router/index.ts` 中所有 `component:` 引用，去重后排除布局 `AppShell`，得到 **47 个路由页面组件**（与原型 README §4 的 47 个页面入口一致）。脚本对每个页面做模块图遍历，并全量兜底扫描 `src`，任何 `mock` 路径或 import 即失败。

### 2.2 改造内容

| 改动 | 文件 | 说明 |
|---|---|---|
| 删除 mock 数据层 | `src/mock/**` | 整个目录移除；`src/views/MiscView.vue`（未被路由引用）一并删除 |
| 新增领域模型 | `src/api/types.ts` | 从 mock/types 迁移并补充 `statusKey/reworkCount/progress/name/mediaUrl` 等字段；导出 `ERROR_TYPES` |
| 新增响应式数据仓 | `src/api/state.ts` | 数组初始为空，只由 `src/api/sync.ts` 写入；保留 `db.xxx` 读取方式，页面改动最小 |
| 新增展示纯函数 | `src/utils/format.ts` | `fmtTime/fmtDuration/segmentStats/taskStatusTag/mulberry32`，无业务数据 |
| 接口适配 | `src/api/sync.ts` | 后端 camelCase → 页面模型；`toTask` 补进度、外部 ID、媒体名 |
| 登录态 | `src/main.ts`、`src/stores/session.ts` | 启动时 `hydrate()` 用 Cookie 恢复会话；移除 `VITE_USE_MOCK` 分支 |
| 页面接入 | 24 个 view + 3 个 component | 全部改为 `@/api/state`、`@/api/types`、`@/utils/format` |

### 2.3 页面级补充接入

- `RecordingsView`：去掉硬编码 ID/文件名/上传人，改用 `loadProjectTasks` + 任务 `name/mediaUrl/updatedAt`。
- `WorkDetailsView`：成员列表改为从任务 `assignee` 聚合，去掉固定 4 人演示数据。
- `AnnotationTasksView`：接入任务列表，进度改用后端 `progress`。
- `AllocateView`：挂载时 `loadProject`，子组织为空时展示真实空态。
- `DepartmentsView` / `SubOrgsView`：挂载时加载成员/组织，按真实数据聚合。
- `MemberConfigsView` / `MemberCenterView` / `ReworkManagement` / `AppShell`：补齐 `loadProjects/loadOrgs/loadProjectTasks` 并发加载。
- `ReviewEditor`：驳回原因改用 `flow.ERROR_TYPES` 对应枚举，移除 `db.invalidReasons` 空数组依赖。

---

## 3. 回归与构建结果

### 3.1 静态检查

```bash
cd prototype/vendor-workspace
npm run audit:routes   # ✓ 47 个路由页面，0 mock 残留
npm run typecheck      # vue-tsc --noEmit，0 error
npm run build          # ✓ 203 modules transformed
```

构建产物：`dist/index.html` 0.44 kB、CSS 119.21 kB、JS 387.74 kB（gzip 121.12 kB）。

### 3.2 后端接口回归（临时库 `data/chunke.db` 副本，端口 8199）

- 20 个 GET 接口全部 200：overview、orgs、members、projects、项目详情/成员/任务/质检队列/交付/统计/质效/配置/考试/台本/错题/我的统计/团队统计/权限/邀请/返修。
- 写路径全部通过：
  - 领取任务 → 保存 3 段草稿 → 读取一致 → 提交 → 进入质检队列；
  - 逐段驳回 → 质检提交退回 → `rework_count+1` + 返修事件 → 再分配标注员；
  - 重新提交 → 全段通过 → 质检提交 → 任务 `review_done`（待验收）；
  - 新建批次/节点 → 提交批次 → 验收通过；
  - 邀请创建 → 待审批列表 → 审批通过；
  - 权限矩阵保存、项目配置保存并回读、考试提交判分、台本审批；
  - 组织成员创建/停用/删除、项目成员增/改/删。
- 结论：状态流转均走 `flow.transition`，未发现 4xx/5xx；临时库测试，不影响正式 `data/chunke.db`。

---

## 4. 本轮决策

| 编号 | 决策 | 理由 |
|---|---|---|
| D1 | **彻底删除 `src/mock`，不做 `VITE_USE_MOCK` 双轨** | P3 验收要求「无 mock 残留」；双轨会保留大量分支，且后端已可本地启动，离线演示价值低于维护成本 |
| D2 | 保留页面原有 `db.xxx` 读取方式，用 `src/api/state.ts` 作为唯一数据仓 | 47 个页面全量重写风险高；数据仓初始为空、只由 API 写入，既满足无 mock，又把改动限制在数据层 |
| D3 | 47 路由口径采用「路由组件去重后排除 AppShell」 | 与原型 README 的 47 个页面入口一致，且可脚本化、可重复验收 |
| D4 | ~~非映射范围的辅助页（组织设置/服务商/审核/AI 质检/录音上传）保留静态占位~~ → P4-6 已改为补齐真实接口 | P3 阶段为避免扩大范围先占位；P4 按产品要求补接口，仅新增表与 `/api/vendor` 端点 |
| D5 | 启动时先 `hydrate()` 再挂载 | 刷新页面时 Cookie 仍有效，原逻辑会因 localStorage 为空被守卫踢回登录页 |

---

## 5. P4 执行结果（2026-11-30）

### 5.1 后端新增

| 编号 | 交付 | 位置 |
|---|---|---|
| P4-1 | `project_sub_orgs` 表；`GET/POST /api/vendor/projects/{pid}/sub-orgs`、`DELETE .../{sid}`、`GET /api/vendor/org/sub-orgs`（候选子组织）；`projects.allocated_hours` 由分配记录汇总 | `app/db.py` v11、`app/vendor.py` P4 段 |
| P4-2 | `GET/POST/PATCH/DELETE /api/vendor/org/teams`；`PATCH /api/vendor/org/members/{uid}` 支持 `teamId`（成员移入/移出部门，同步 `team_members`） | 同上 |
| P4-3 | `quick_tools` 表 + `GET/POST/PATCH/DELETE /api/vendor/quick-tools`（同用户快捷键唯一） | 同上 |
| P4-5 | `delivery_nodes.acceptor_id` 列；`GET /api/vendor/projects/{pid}/delivery-acceptors`、`PATCH .../deliveries/nodes/{nid}`；建批次/节点支持 `acceptorId` | 同上 |
| P4-5 | 成员 `recording` 改按「该成员音频任务时长」汇总（`_recording_summary`），无数据时才显示「暂无录音累计」 | 同上 |

### 5.2 前端接入

| 页面 | 改动 |
|---|---|
| `AllocateView` | 子组织候选（可搜索、点选）+ 分配时长/后缀表单 → 真实分配；已分配列表支持撤销；分配进度取自后端 |
| `DepartmentsView` | 部门树改为 `teams` 接口；支持新建/停用部门；成员行内下拉可调整部门 |
| `QuickToolsView` | 新建/编辑/删除全部落库，`actionKey` 与中文标签互转 |
| `MemberCenterView` | 新增成员（姓名/账号/手机/角色/部门）、移除成员入口 |
| `AcceptanceView` | 「新建交付批次」表单；节点表新增「验收员」下拉，绑定 `acceptorId` |
| `MemberConfigsView` | 部门筛选改为真实 `teams`；成员状态筛选改为活跃/停用（原「已配置/未配置」无数据源，选了会清空列表） |
| `ProjectDetailView` | 子组织分配列表读取真实 `subOrgs`（含分配时间、状态） |

### 5.3 验收

```bash
.venv/bin/python scripts/test_vendor_p4.py   # 37 项断言全部 PASS（临时库副本）
cd prototype/vendor-workspace
npm run audit:routes   # ✓ 47 路由 / 0 mock
npm run typecheck      # ✓ 0 error
npm run build          # ✓ 203 modules
```

回归覆盖：迁移建表幂等、子组织分配/重复分配/超目标/撤销、部门增改删与成员移动、快捷工具 CRUD 与快捷键去重、录音累计、交付节点验收员绑定与改派、批次带节点创建。

### 5.4 G4/G5 真实接口（P4-6）

| 页面 | 接口 / 数据来源 | 说明 |
|---|---|---|
| 组织设置 | `GET/PUT /api/vendor/org/settings`、`PUT .../threshold`、`POST/DELETE /api/vendor/org/ip-whitelist` | 新增 `org_configs`、`org_ip_whitelist`；名称写回 `orgs.name`（同租户重名校验），描述/行业/完成率门槛落库；IP 做格式校验与去重（仅登记展示，不拦截访问，避免影响其它系统） |
| 服务商列表 | `GET/DELETE /api/vendor/partners` | 新增 `partners`；解除合作只置 `status=ended`，保留历史 |
| 合作申请 | `POST /api/vendor/partner-requests`、`GET ...?box=inbox|mine`、`POST .../{id}/decide` | 新增 `partner_requests`；接收方管理员审批，通过后双方自动建立合作关系 |
| 我的标注 | `GET /api/vendor/my-annotations`、`GET .../nodes` | 读既有 `annotations` / `qc_records` / `appeal_records` / `annotation_segments`，支持状态、质检状态、节点、范围（仅我的/全组织）与分页 |
| 审核工作台 | `GET /api/vendor/audit/workbench`、`POST /api/vendor/audit/submit`、`DELETE .../deliveries/nodes/{nid}` | 按批次聚合交付节点；卡片与 Tab 计数实时计算；提交选中节点到平台验收；支持删除节点 |
| AI 质检结果 | `POST /api/vendor/tasks/{tid}/ai-validate`、`POST /api/vendor/ai-validate/batch`、`GET /api/vendor/ai-validations` | 新增 `ai_validations`；默认走规则引擎（空文本/时间异常/过短/重叠/重复/缺说话人），可选 `useLlm` 调用已配置大模型复核（未配置时自动降级为纯规则） |
| 录音上传 | 复用既有 `POST /api/import`（multipart，前端 `http.upload`） | 文件夹批量上传与页面录音均写真实媒体文件并生成音频任务；页面录音用 Web Audio 采集并编码为 16kHz/单声道 WAV，避免 webm 被识别成视频 |

> **兼容性**：G4/G5 只新增表（v12）与 `/api/vendor` 接口，未修改任何既有端点、既有表结构或既有前端；录音上传复用平台既有的 `/api/import`，不改变其行为。

### 5.5 仍未完成

**G10**：未接 Playwright；当前回归 = 类型检查 + 构建 + 路由静态审计 + 两个接口脚本（`test_vendor_p4.py` 37 项、`test_vendor_g4g5.py` 55 项）。建议后续补 47 路由冒烟与「领取→标注→质检→交付」写路径 E2E。

## 6. 复现命令

```bash
# 后端（正式库）
cd <repo>
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8100

# 前端
cd prototype/vendor-workspace
npm install
npm run dev            # http://127.0.0.1:5173，/api 代理到 8100
npm run audit:routes   # 47 路由 / 0 mock
npm run typecheck
npm run build

# P4 接口回归（复制 data/chunke.db 到 data/tmp/p4test.db，不动正式库）
cd <repo>
.venv/bin/python scripts/test_vendor_p4.py
.venv/bin/python scripts/test_vendor_g4g5.py
```

演示账号：`admin / chunke123`（平台管理员）；供应商侧账号可用 `liuxiao / chunke123` 等种子账号。
