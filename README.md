# 春科数据标注平台 v4

面向国家人工智能应用中试基地（消费领域·家居家电方向）的数据标注平台，覆盖 **数据导入 → 数据集版本 → 任务分派/领取 → 多模态标注 → 智能质检 → 验收交付 → 结算与集成** 全链路。

- 后端：**FastAPI + SQLite（WAL）**，版本 `1.0.0`
- 春科管理前端：**原生 HTML/CSS/JS**（无 Node 构建步骤，hash 路由 SPA）
- 供应商标注前端：**Vue 3 + Vite + TypeScript + Pinia**，独立构建、独立域名部署
- 采集端：**XR方言留声机原生微信小程序**（PCM/WAV 录音、任务、机检与返修）
- 部署：本地 venv / Docker / Docker Compose + Nginx TLS 反向代理

## 线上入口与系统边界

| 系统 | 地址 | 说明 |
|---|---|---|
| 春科数据标注平台 | https://label.chunkeai.com/ | 原生多模态标注、数据集、组织、运维和采集管理后端入口 |
| 仿阿里供应商标注平台 | https://mark.tmpchunke.com/ | 长音频拉框、转写、质检、返修与交付，使用独立 Vue 静态站点 |
| 方言采集管理台 | https://label.chunkeai.com/collection-admin | 语料包导入、批次发布、录音审核、交付和发音人管理 |
| 方言采集小程序 | 微信开发者工具导入 `miniprogram/` | C 端发音人领取任务、录音、返修和资料维护 |
| Swagger 文档 | https://label.chunkeai.com/docs | FastAPI OpenAPI 文档 |
| 健康检查 | https://label.chunkeai.com/health | 后端存活检查 |

**两套浏览器前端必须使用各自独立域名，不要共用路径或互相覆盖静态资源。** `label.chunkeai.com` 保持原春科平台，`mark.tmpchunke.com` 只承载 `prototype/vendor-workspace/dist`；二者按需调用同一个后端 API，并通过项目成员和任务角色授权共享指定业务数据。微信 C 端发音人不是内部标注成员，详见下文的内外部用户隔离规则。`nip.io` 临时域名已不再作为正式入口。

本地开发入口：

| 入口 | 地址 |
|---|---|
| 春科平台首页 | `http://127.0.0.1:8100` |
| 方言采集管理台 | `http://127.0.0.1:8100/collection-admin` |
| 供应商工作台开发服务 | `http://127.0.0.1:5173` |
| 健康检查 | `GET /health` |
| Prometheus 指标 | `GET /metrics` |
| Swagger 文档 | `GET /docs` |
| 差距分析与演示清单 | [docs/bid-gap-analysis/bid-gap-analysis.html](docs/bid-gap-analysis/bid-gap-analysis.html) |

### 三级平台入口

登录后按角色自动进入对应工作台，三套入口共享同一账号体系与数据隔离规则：

| 入口 | 路由前缀 | 面向角色 | 主要功能 |
|---|---|---|---|
| 管理平台 | `#/admin/*` | 平台管理员 | 租户、组织、用户、RBAC、安全合规、平台监控 |
| 租户平台 | `#/tenant/*` | 租户管理员 | 本租户项目/团队/成员、租户内统计、验收中心 |
| 项目平台 | `#/project/:pid/*` | 项目经理、标注员、质检员、验收员 | 我的任务、标注工作台、质检、验收、数据集 |

旧链接（如 `#/tasks`、`#/qc`）会自动重定向到当前入口对应的三段式路由，不影响已有书签。

### 供应商工作台高保真原型（`prototype/vendor-workspace/`）

仓库内另附一套 **Vue 3 + Vite** 供应商工作台，还原钉钉「ding-tag」标注平台供应商侧（`/vendor/*`）的页面与交互，数据层已对接本仓库后端的 `/api/vendor/*`：

```bash
# 先启动本仓库后端（8100），再启动前端（Vite 将 /api、/media 代理到 8100）
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8100
cd prototype/vendor-workspace
npm install
npm run dev          # http://127.0.0.1:5173
```

- 演示账号：`admin` / `chunke123`（平台管理员）、`liuxiao` / `chunke123`（项目经理）、`wangmin` / `chunke123`（标注员）、`zhoulan` / `chunke123`（质检员）；执行任务前仍需具备对应项目的成员资格和任务角色。
- 覆盖长音频拉框标注、质检、返修、交付验收、数据统计、错题与组织管理。
- 标注与质检编辑器采用独立全屏布局：上方音频总览和主波形，中间播放/倍速/缩放控制，下方转写编辑，右侧拉框列表和状态筛选。
- 使用真实 `<audio>` 播放与 Web Audio 解码波形，支持拖动定位、倍速和 HTTP Range 分段加载；采集子目录中的 WAV 也可经鉴权媒体接口读取，不再使用计时器或随机波形模拟播放。
- 47 个路由页面已无 mock 残留；验收命令 `npm run audit:routes`、`npm run typecheck`、`npm run build`。
- 进度、差距与遗留项见 [docs/vendor-workspace-roadmap.md](docs/vendor-workspace-roadmap.md)。

### XR方言留声机：方言采集小程序与生产闭环（`miniprogram/`）

原生微信小程序，AppID 为 `wxd4086674e6caa037`，后端复用本仓库账号、会话与 SQLite 数据层，接口统一位于 `/api/collection/*`。覆盖 **语料导入 → 批次发布 → 发音人领取 → 本地录音 → 断点重传 → 机检/人工质检 → 返修 → 合格交付 → 供应商标注** 的完整流程。详细小程序说明、提审清单与最近变更见 [miniprogram/README.md](miniprogram/README.md)。

#### 采集端能力

- **先浏览后登录**：小程序默认进入游客首页，未登录可浏览采集流程、录音规范，并通过 `/api/collection/public/tasks` 与 `/api/collection/public/batches` 查看真实公开单句和整套任务；点击领取时才要求登录，不强制授权手机号、头像或昵称。
- **账号与授权**：准备领取任务时再选择平台账号或微信 `jscode2session` 登录；登录后不强制资料引导，接单时统一检查头像、昵称、性别、年龄、地区、方言和采集授权，缺失项会引导到个人资料页补齐。
- **单句与整套任务**：我的任务、公开采集、状态筛选、返修优先、批次名额领取；每位领取人拥有独立的整套录制明细。
- **合格份数控制**：同一文本按不同发音人的合格录音计数，全部文本达到目标份数后批次自动完成，避免重复领取导致超采。
- **原始音频**：`RecorderManager` 录制 16kHz / 16bit / 单声道 PCM，本地封装 WAV，支持回听、60 秒自动停止和实时音量波形。
- **弱网可靠性**：录音先写本机待上传队列；上传失败保留原文件，支持单条续传和批量重传；服务端按 `local_id` 幂等处理并校验任务归属、文件哈希和音频参数。
- **质量闭环**：时长、静音边界、空音频、重复内容等自动检查；管理台人工试听、通过、返修和批量审核，返修意见回传小程序。
- **钱包**：方言币余额、任务冻结、累计结算和最近流水；1 元 = 100 方言币，支持微信小程序虚拟支付充值、提现申请、后台审核和微信零钱转账。
- **提现规则透明化**：钱包主页提供精简规则入口，独立提现页完整展示当前可提现额度、微信支付单笔最低 0.10 元（10 方言币）、每日不限申请次数、全天可申请、0 元手续费、本人实名微信零钱及预计 1～3 个工作日完成审核；明确提示“审核后付款、非即时到账”。审核通过后需在 24 小时内确认收款，确认后微信立即执行转账；超时关单、审核拒绝、付款失败或取消后自动解冻。付款成功同步扣减余额与冻结金额，防止重复提现。

#### 小程序页面与交互

| 页面 | 路径 | 主要体验 |
|---|---|---|
| 品牌登录 | `pages/login/login` | 用户主动选择后进入，支持微信快捷登录和平台账号登录 |
| 首次引导 | `pages/onboarding/onboarding` | 可选资料引导，不作为登录或浏览的强制步骤 |
| 乡音首页 | `pages/home/home` | 默认入口；游客浏览采集介绍，登录后展示个人进度和推荐任务 |
| 任务中心 | `pages/tasks/tasks` | 游客可浏览参与说明；登录后查看我的/公开任务和状态筛选 |
| 整套采集 | `pages/batch/batch` | 批次进度、语料筛选、返修优先和连续录制 |
| 录音工作台 | `pages/record/record` | 大字语料、语义参考、沉浸录音台、回听、上传和质检状态 |
| 待上传中心 | `pages/uploads/uploads` | 本机 WAV 列表、失败状态、单条续传和批量重传 |
| 我的钱包 | `pages/wallet/wallet` | 余额指标、档位充值、流水、提现记录和精简规则入口 |
| 独立提现页 | `pages/withdraw/withdraw` | 可提余额、金额输入、全部提现、完整规则、固定提交按钮和申请进度 |
| 个人中心 | `pages/profile/profile` | 发音人档案、地区/方言、定位、授权和采集保障 |

UI 使用暖白背景、墨绿主色与陶橙强调色，统一卡片、按钮、标签、表单、空状态和触摸反馈；录音页突出大字语料和实时波形。提现由底部弹层升级为独立页面，金额与提交操作优先，提供方言币单位、人民币实时换算、就地错误提示、0 手续费说明和提交后的进度反馈。基础库版本见 `miniprogram/project.config.json`，私有开发者设置 `project.private.config.json` 不入库。

#### 采集管理台

浏览器访问 `http://127.0.0.1:8100/collection-admin`，使用有采集管理权限的平台账号登录：

1. **生产总览**：发音人、任务、合格时长、质检中和返修数据。
2. **语料包导入**：上传 `.7z` / `.zip`，按目录配对解析 XLSX 与 JSONL，保留方言原文、转写、标准义、参考时长、实体和地区；相同文件哈希幂等导入。
3. **发布管理**：按地区定向或公开发布，配置每条文本目标份数、可领取人数与准入方式；发布记录支持再次发布。
4. **录制与质检**：查看批次、个人任务和逐条文本进度，试听原始 WAV，填写返修意见或批量审核。
5. **交付**：按原目录和模板导出合格 ZIP；已完成批次可幂等发布到供应商标注平台，并同步发音人、地区、设备和场景元数据。
6. **资金与人员**：发音人认证、提现审核、微信转账和状态追踪。

#### 采集完成口径、状态映射与用户隔离

**批次完成口径**：假设一次发布包含 100 条不同文本，每条要求 10 份合格录音，则目标为 `100 × 10 = 1000` 条合格录音。公开批次可设置 10 个领取名额，每位发音人领取并读完整套 100 条；只有每条文本都达到目标合格份数，批次才自动变为 `completed`。质检中和已返修录音不计入合格进度，重复点击领取不会重复占用名额。

**同一甲方语料包可以多轮发布**：每次发布生成独立 `releaseNo`、轮次、地区批次和领取记录，不覆盖历史批次。公开采集支持 20/50/100 条等整包任务，也支持按地区匹配发音人；发音人领取前必须补齐性别、年龄段、省/市/区县和方言资料并完成采集授权，设备信息由录音端自动采集。

**采集状态与标注状态严格分离**。采集审核通过只表示音频具备进入标注环节的资格，不代表已经标注或标注质检通过：

| 阶段 | 状态与数据规则 |
|---|---|
| 采集批次 | `collecting → completed`，合格录音达到每条文本的目标份数后完成 |
| 发布到供应商平台 | 每条合格 WAV 创建 `pending`（待标注）任务，`assignee_id` 和 `reviewer_id` 均为空 |
| 初始转写 | 语料原文作为 `draft` 草稿和 `pending` 分段保留，供标注员校对；不生成标注 `qc_records` |
| 标注流程 | `pending → annotating → submitted → review → review_done → done` |
| 交付批次 | 初始为 `pending`，后续由供应商平台的质检、验收流程推进，与采集审核结果无关 |

**内部成员与 C 端发音人隔离**：

- 内部账号 `users.user_source='internal'`，微信发音人为 `external`；微信用户统一归入只读组织 `external-speakers`（外部发音人）。
- 外部发音人不会写入内部项目的 `project_members`，不能领取内部标注任务，也不会出现在总部“内部成员”目录。
- 发布采集批次时只把发布人加入供应商项目为 `manager`，不会把录音发音人自动变成标注员。
- 标注员、质检员需先加入对应项目，再通过任务分派获得 `assignee_id` / `reviewer_id`。例如王敏负责标注、周岚负责质检时，必须分别授予 `annotator` / `reviewer` 项目角色，不能只登录账号就假设拥有项目权限。
- 供应商“成员管理”提供“内部成员 / 外部发音人”两个目录，外部目录只读；跨组织查询仍受管理员或项目经理权限约束。

**媒体与元数据**：原始 WAV 按来源保存在 `data/media/collection/` 或其导入批次子目录。供应商任务保留 `external_id`，并同步录音设备、性别、年龄段、省市区、方言、话题和场景；播放器通过登录会话或媒体 Token 访问 `/media/{filename}`，后端按采集记录解析嵌套路径并支持 Range 播放。备份数据库时必须同时备份整个媒体目录。

#### 本地运行小程序

```bash
# 1. 启动完整后端（包含采集、管理台和钱包接口）
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8100 --workers 1

# 2. 如需独立部署不含钱包的采集服务，可运行
.venv/bin/uvicorn app.collection_server:app --host 0.0.0.0 --port 8101 --workers 1
```

用微信开发者工具导入 `miniprogram/`，修改 `miniprogram/config.js`：

```js
module.exports = {
  apiBaseUrl: 'http://127.0.0.1:8100', // 真机改为电脑局域网地址或 HTTPS 域名
  showDemoAccount: true,               // 生产必须改为 false
  sampleRate: 16000,
  maxDurationSeconds: 60,
  enablePaymentFeatures: true          // true 显示钱包和提现咨询入口；false 隐藏入口，功能代码保留
}
```

- **支付入口开关**：`enablePaymentFeatures: true` 时，“我的 → 我的钱包”和“客服与提现咨询”正常显示，用户可充值、查看流水、发起提现。改为 `false` 时入口隐藏，但钱包、独立提现页、支付接口及后端结算代码全部保留；重新上传即可切换。
- 本地演示账号：`wangmin` / `chunke123`；开发者工具可关闭域名校验，真机必须配置 `request` 与 `uploadFile` HTTPS 合法域名。
- 微信一键登录已在 `POST /api/collection/auth/wechat` 实现。服务端需配置 `WX_MINIPROGRAM_APPID` 和 `WX_MINIPROGRAM_SECRET`，未配置时明确返回 503，不伪造微信身份。
- 录音和定位分别需要麦克风与位置权限；基础库或微信版本不支持对应支付能力时，应先在真机验证再发布。
- `app/collection_server.py` 是精简采集服务入口；钱包接口由完整入口 `app.main:app` 提供。

#### 虚拟支付与提现架构

```text
小程序 requestVirtualPayment / requestMerchantTransfer
                  │
                  ▼
FastAPI 主服务（订单、钱包、冻结、幂等流水、提现审核）
                  │ X-Payment-Gateway-Token
                  ▼
独立支付网关 app.payment_gateway:app
                  │ 微信支付 APIv3 / 虚拟支付签名 / 商家转账
                  ▼
微信支付与虚拟支付回调 → 验签/解密 → 主服务幂等入账或结算
```

支付网关可用独立镜像启动：

```bash
docker build -f deploy/xr-payment-gateway.Dockerfile -t xr-payment-gateway .
docker run -d --name xr-payment-gateway -p 8000:8000 \
  --env-file /secure/path/xr-payment.env \
  -v /secure/path/wechat-certs:/certificates:ro \
  xr-payment-gateway
```

主服务和网关的必填环境变量见 [10. 配置项](#10-配置项)。生产环境必须启用回调验签、使用独立强随机网关 Token，并确保证书目录只读挂载；密钥、AppSecret、APIv3 Key、AppKey 和商户私钥均不得写入仓库。

#### 微信小程序提审核对清单

代码侧已经落实：提现规则主页与弹层双展示、0.10 元最低限额、每日不限次数、全天申请、0 元手续费、本人实名零钱、非即时到账提示、24 小时确认收款、超时/失败/取消解冻、付款成功扣减余额、真实查询收款和客服入口。以下事项必须在微信公众平台或商户平台完成，不能仅靠修改代码替代：

1. **主体与类目**：按虚拟支付和商家转账各自的准入要求完成主体认证、类目和资质配置；小程序简介中明确说明包含虚拟币购买及任务酬劳提现服务。
2. **商户绑定**：确认小程序 AppID 与商家转账商户号已绑定，商户已开通“佣金报酬/劳务报酬”对应场景；`XR_TRANSFER_SCENE_ID` 必须与实际获批场景一致，场景报备信息与真实方言采集酬劳一致。
3. **转账限额**：在商户平台确认单笔最低额度已调整为 0.10 元，单笔/单用户/单日额度满足页面规则；运营账户有足额测试资金，API 调用 IP 已加入白名单。
4. **确认收款**：使用当前新版 `/v3/fund-app/mch-transfer/transfer-bills` 接口和 `CONFIRM_PAGE` 模式，真机验证 24 小时内确认、确认后转账、超时关单与解冻；不要混用已停止新接入的旧版接口。
5. **审核测试号**：提供可登录全部功能的账号和密码，预置不少于 100 方言币可提现余额及一条可处理的提现记录，不能让审核员先充值才能体验。另提供后台审核账号或完整操作说明。
6. **客服渠道**：在微信公众平台启用客服，验证“我的 → 客服与提现咨询”可以发起会话，并安排人员处理提现进度和失败投诉。
7. **提审材料**：附上钱包主页规则、独立提现页、待收款记录三张真机截图，以及“申请 → 后台审核 → 发起付款 → 用户确认 → 零钱到账 → 余额扣减”的测试说明；不要只截取充值页。
8. **真实小额验收**：提审前用 0.10 元或商户允许的最小金额走通一次真实流程，再分别验证取消、审核拒绝和超时关单后余额恢复，确保页面文案与资金结果一致。

官方依据：[微信小程序平台运营规范](https://developers.weixin.qq.com/miniprogram/product/)（支付提示、用户知情权、完整性与测试账号）、[小程序虚拟支付](https://developers.weixin.qq.com/miniprogram/dev/platform-capabilities/business-capabilities/virtual-payment.html)、[商家转账常见问题](https://pay.weixin.qq.com/doc/v3/merchant/4013778940)（最低金额、24 小时确认和立即执行转账）。

采集接口回归：`.venv/bin/python scripts/test_collection.py`。试录版本沿用本地媒体与 SQLite；规模量产按生产部署规划迁移 PostgreSQL 与 S3/MinIO。

### 拾音方言采集（`shiyin/`）与千城交付

拾音是标注团队在手机网页上陪发音人录音的采集系统（Node + Vue，说明见 [shiyin/README.md](shiyin/README.md)），已迁入本仓库，和平台**共用 `data/chunke.db`**：

- 拾音自己的表都以 `sy_` 开头；账号用平台的 `users`（扩展信息在 `sy_user_profiles`，视图 `sy_users`），操作日志写平台 `audit_log`（action 前缀 `shiyin.`）。密码格式与平台一致，两边同一账号同一密码。
- 录音文件在 `data/shiyin/files/`（`SHIYIN_FILES_DIR` 可改）；平台 `/media/{录音uuid}.wav` 找不到文件时会回落到这里。
- 拾音任务包审核通过时，录音直接写成平台项目 `SHIYIN-BATCH-{批次id}` 下的标注任务（预标注 = 转写 + 有效发声段），批次详情页可补推、跳转标注项目。

仿阿里供应商标注平台（mark）对拾音数据的导入导出（后端 [app/shiyin_qiancheng.py](app/shiyin_qiancheng.py)）：

| 功能 | 入口 | 接口 |
|---|---|---|
| 导入拾音语音包 | 标注数据管理页「导入拾音语音包」 | `POST /api/vendor/projects/{pid}/shiyin-import`（multipart：`file`、可选 `dialect_py`、`batch_name`） |
| 千城交付包预览 | 交付工作台「导出千城交付包」→ 预览 | `POST /api/vendor/projects/{pid}/qiancheng/preview` |
| 生成 / 记录 / 下载 / 作废 | 同上弹窗 | `POST·GET …/qiancheng/exports`、`GET …/exports/{eid}/download`、`POST …/exports/{eid}/void` |

- **导入**：上传拾音管理后台「按批次导出语音包」的 zip（`{批次}/{市|省}/{区县}/{base}_metadata.jsonl` + `audio/*.wav` + `拾音明细.csv`）。每条录音一条任务（`external_id` = `audio_id`，重复自动跳过），每次导入建一个交付批次；省市县拼音、方言拼音、发音人、性别年龄、噪音场景等千城交付要用的信息存在标注 payload（`source: "shiyin"`）。zip 里没有方言拼音，常见方言内置（西南官话 → `xinanguanhua`、吴语 → `wuyu`…），不认识的要在导入时手填。
- **导出**：只打包状态为 `review_done`（质检通过）/ `done`（已验收）且未交付过的任务，文字与起止取标注后的最终结果（`annotation_segments`），按《千城方言数据交付格式》生成 `source_{供应商}/{试录|正式}/ds_{日期}/{方言}/{省}/{市}/{区县}/…`、metadata.jsonl、三级 dataset_info（直辖市无市级）和可选 `其它文件/发音人信息.xlsx`。自检剔除：有效时长不在 2～60s、起止异常、转写不规范（与拾音规则一致）、缺普通话文本、与本包或已交付重复、音频丢失、多段标注、非拾音导入的任务。交付台账 `qiancheng_exports` / `qiancheng_export_items` 保证一条任务只交付一次，作废后可重导；压缩包在 `data/exports/qiancheng/`，由作业中心后台生成（作业类型 `qiancheng_export`）。
- **标注与质检**：拾音导入的任务在 mark 标注页走「千城 · 单句」布局，右侧实时显示千城检查（规则与导出剔除一致，前端 `src/utils/qiancheng.ts` 与后端 `annotation_checks` 两边同步改）；有红色错误时后端拒绝提交，整条不能用的「标记无效」（`payload.invalid`），导出时剔除为「标注判无效」。标注页停手 2 秒自动保存、离开前保存，提交后自动打开下一条（先做退回的，再从任务池按顺序领）；快捷键 Tab 只播本段、Alt(+Shift)+←/→ 微调起止、Ctrl+S 保存、Ctrl+Enter 提交并下一条。质检页千城任务每段须明确判定，打回原因用 `flow.QIANCHENG_QC_REASONS`，有「通过并下一条」；被退回的任务在标注页、返修工作台显示质检意见。
- 回归：`.venv/bin/python scripts/test_shiyin_qiancheng.py`（临时库与媒体目录，不碰 `data/chunke.db`）。

---

## 目录

- [1. 核心能力](#1-核心能力)
- [2. 技术架构](#2-技术架构)
- [3. 目录结构](#3-目录结构)
- [4. 环境要求与依赖分层](#4-环境要求与依赖分层)
- [5. 快速开始](#5-快速开始)
- [6. 生产部署](#6-生产部署)
- [7. 功能详解](#7-功能详解)
- [8. 演示路径](#8-演示路径)
- [9. API 摘要](#9-api-摘要)
- [10. 配置项](#10-配置项)
- [11. 数据、备份与恢复](#11-数据备份与恢复)
- [12. 测试与压测](#12-测试与压测)
- [13. 故障排查](#13-故障排查)
- [14. 外部依赖与已知限制](#14-外部依赖与已知限制)
- [15. 安全说明](#15-安全说明)
- [16. License](#16-license)

---

## 1. 核心能力

| 能力域 | 主要内容 |
|---|---|
| 多租户与平台控制台 | 管理平台 / 租户平台 / 项目平台三套入口；平台 → 租户 → 项目三级隔离；`tenant_members` 多对多成员关系；用户/项目/存储配额；用量计量与计费策略；会话级租户切换 |
| 组织与权限 | 平台角色 + 项目角色 + 自定义角色；超级管理员、租户管理员、项目经理、标注员、质检员、验收员；任务级角色授权；RBAC 权限矩阵 |
| 数据集与作业 | ZIP/URL/FTP/HDFS/S3-兼容导入、分片续传、版本快照/diff/回滚、生命周期与回收站 |
| 任务治理 | 任务大厅、任务包、领取锁、条件工作流、暂停/恢复/终止、包级退回与返工历史；质检通过后进入待验收，验收通过才完成 |
| 模板编排 | 组件库、嵌套容器、属性与校验、版本升版与灰度投放、模板驱动表单 |
| 多模态标注 | 图片/音频/视频/文本/点云/LLM/多模态/PDF 八类工作台；文本嵌套实体与语义匹配、语音语种/强度/发音校对、视频行为区间/逐帧、点云关键点/车道线/4D 帧序列 |
| 图片图形工具链 | 画布直绘矩形/多边形/圆形/自由曲线，画笔/填充/橡皮擦分割实例（异色），关键点骨骼连线与批量复刻，整图分类与场景属性，缩放/平移/旋转/镜像/多图对比，区域合并拆分 |
| 3D 点云工作台 | three.js r160 透视渲染（本地 vendor，无 CDN 依赖）；轨道/平移/缩放；3D 框画布交互（放置/拉伸/旋转/复制）；框选/多边形点云分割（RLE 存储）；车道线折线；ROI 裁剪与强度筛选；二进制 PCD/BIN/PLY 解析；**2D 相机双视图 + 标定投影联动**；**内置 AI 预标注**（地面滤除→聚类→PCA 拟合框）；4D 帧序列时间轴 |
| 规范与预警 | 可复用标注规范模板库（示例截图/PDF 附件），绑定项目后工作台实时展示规范要点；保存/提交自动跑规则引擎，违规即时预警（428 确认后强制提交） |
| 批量审核 | 质检/验收队列勾选批量通过/驳回（统一意见+错误类型+退回阶段），逐条失败原因，全部写入审计日志 |
| 多语言 | 中 / 英 / 越三语界面（顶栏一键切换，本地持久化），覆盖导航、登录、工作台、任务中心、状态与常用按钮；词典集中可扩展 |
| 数据管理 | 项目级「数据管理」页：数据资产统计（条目/总时长/任务包/项目）、四类上传入口（本地/续传/长音频切分/作业队列）、可搜索数据资产表 |
| 模态工作台 | 语音/图像/点云独立生产台：生产 KPI（标注中/返修中/待质检/已完成）、继续生产卡（继续标注或一键领取并标注）、返修区、我的队列 |
| 生产线与结算 | 任务包**时长配额**（目标/已分配/剩余，领取按 est_minutes 扣减）与**双轨计价**（按件/按时长，项目级 billing.mode）；长音频**切分工序**（作业中心一键切成子任务）；**考试门禁**（项目可选开关，未通过不能领取）；**申诉仲裁**（验收驳回可申诉，仲裁留痕）；**错题本+错题广场**（驳回错误类型按人聚合 + 团队匿名广场）；**结算中心**（已交付任务按周期生成结算单：草稿→确认→支付）；**邀请制注册与审批**（邀请码加入组织，直进/审批两种模式）；**AI 助手**（读取任务规范与质检记录问答，可接大模型） |
| 交互式算子 | **本地真实实现，无伪造输出**：OCR=RapidOCR（ONNX 中文识别，真实文本+置信度）；SAM 类分割=GrabCut 图割/区域生长（OpenCV 真实算法，框/点提示）；LLM 润色/QA 生成/AI 助手=Ollama（自动发现本机模型）或 OpenAI 兼容服务；文档问答=抽取式检索（带出处）+LLM 生成双路；ASR=FunASR worker；图像检测=Grounding DINO/YOLO worker；视频跟踪=关键帧插值+运动估计（如实标注）；均可再配置 `operator.<name>.url` 切换更强模型 |
| 智能质检 | 规则引擎 + 质检算子库 + 阈值/权重/组合规则 + 字符级定位高亮；驳回错误类型（漏标/错标/框选偏差等）与分布统计 |
| 集成与运维 | 双向集成端点、Prometheus/Loki/数据湖、备份恢复、升级回滚、TLS 反向代理 |
| 安全合规 | PBKDF2 口令、SQLite 持久化会话（12h 过期）、IP 白名单、TOTP MFA、OIDC SSO、SCIM 2.0、API Key、媒体短时 Token、水印、审计导出 |

> 原则：**不输出伪造结果**。AI 算子（SAM/OCR/QA/LLM）未配置外部服务时接口明确报错并给出配置指引；本地真实算法（ASR/检测/文本质检/点云聚类预标注/运动估计）全部如实标注算法与来源；几何工具（提示框转多边形、区域录入）明示为手工/几何能力，不冒充 AI。

---

## 2. 技术架构

```text
┌──────────────────────────────────────────────────────────────────┐
│  浏览器 SPA（原生 JS，hash 路由）                                │
│  app.js（框架/工作台） pages_v3.js（作业/大厅/算子/运维）         │
│  pages_v4.js（控制台/模板编排/高级标注/质检算子）                 │
└───────────────────────────────┬──────────────────────────────────┘
                                │ HTTPS / JSON / multipart
┌───────────────────────────────▼──────────────────────────────────┐
│ FastAPI                                                          │
│  main.py        入口、会话、任务、标注、质检、统计、设置          │
│  enterprise.py  RBAC、组织、数据集、任务包、工作流、API v1、SCIM  │
│  workbench.py   模板、版本、导出、预标注、点云、时序、偏好         │
│  ops.py         品牌、存储、MFA/SSO、审计、监控、备份升级          │
│  extras.py      扩展标注、作业队列、通知、抽审、模型仓库           │
│  advanced.py    平台控制台、模板编排、交互算子、质检算子、集成      │
│  editing.py     图像编辑指令标注与规范校验                         │
│  serviceops.py  运营月报、工单 SLA、保密协议、培训考核             │
└───────────────┬───────────────────────────────┬──────────────────┘
                │                               │
        ┌───────▼────────┐              ┌───────▼──────────────┐
        │ SQLite (WAL)   │              │ data/media 本地媒体   │
        │ data/chunke.db │              │ 可选 S3/MinIO 预签名  │
        └────────────────┘              └──────────────────────┘
                │
        ┌───────▼───────────────────────────────────────────────┐
        │ 可选外部服务：SAM / OCR / Track / QA / LLM / ASR       │
        │ Prometheus / Loki / 数据湖 / 集成端点 / OIDC IdP       │
        └───────────────────────────────────────────────────────┘
```

**技术栈**

- Python 3.10+（Docker 镜像为 3.12）+ FastAPI + Uvicorn
- SQLite（WAL 模式，单机零依赖）
- 原生 HTML/CSS/JS，无 Node 构建步骤（点云工作台使用 three.js r160，已 vendor 至 `app/static/vendor/three.module.js`）
- 可选：ffmpeg（音视频预处理）、onnxruntime/scikit-learn（本地预标注）、FunASR 独立 venv（语音转写）
- 部署：Docker / Docker Compose + Nginx TLS

**运行时说明**

- 应用默认单进程 `--workers 1`。SQLite 适合单机小团队并发；写请求频繁或多副本部署时请迁移 PostgreSQL。
- 会话保存在 SQLite `sessions` 表，进程重启不掉登录；Cookie 为 HttpOnly + SameSite=Lax，有效期 12 小时。
- 所有静态资源随 `app/static` 一起发布，无外网 CDN 依赖，内网/离线环境可完整运行。

---

## 3. 目录结构

```text
chunke-label-platform/
├── app/
│   ├── main.py            # FastAPI 入口、中间件、核心业务 API
│   ├── auth.py            # 会话、角色、权限、任务数据范围
│   ├── db.py              # SQLite schema、迁移、种子数据
│   ├── enterprise.py      # 组织/RBAC/数据集/任务包/工作流/API v1/SCIM
│   ├── workbench.py       # 模板/版本/导出/预标注/点云/时序
│   ├── ops.py             # 品牌/存储/MFA/SSO/审计/监控/备份升级
│   ├── extras.py          # 扩展标注/作业/通知/抽审/模型仓库
│   ├── advanced.py        # 平台控制台/模板编排/交互算子/质检算子/集成
│   ├── prelabel.py        # 预标注调度与 ASR worker 包装
│   ├── ai_local.py        # 本地 LLM/OCR/分割服务层
│   ├── overlap.py         # 重叠发言检测（ONNX）
│   ├── editing.py         # 图像编辑指令标注、规范校验、体检与 JSONL 导出
│   ├── serviceops.py      # 运营月报、工单 SLA、保密协议、培训考核
│   ├── collection.py      # 方言采集登录、任务、录音、机检与管理接口
│   ├── collection_imports.py # 语料包解析、发布、交付导出与供应商同步
│   ├── collection_server.py # 不含钱包的独立采集服务入口
│   ├── payments.py        # 方言币钱包、充值、提现与幂等流水
│   ├── payment_gateway.py # 微信支付签名、回调验签解密与商家转账网关
│   ├── shiyin_qiancheng.py # 拾音语音包导入、千城方言交付包导出与交付台账
│   └── static/
│       ├── index.html
│       ├── styles.css
│       ├── app.js         # SPA 框架、任务、图片工作台（图形工具链/规范面板）
│       ├── pages_v3.js    # 作业中心/任务大厅/three.js 点云工作台/质检/运维
│       ├── pages_v4.js    # 控制台/模板编排/高级标注/质检算子
│       ├── collection-admin.html # 方言采集管理台
│       ├── collection-admin.css
│       ├── collection-admin.js
│       └── vendor/
│           └── three.module.js  # three.js r160（本地 vendor，点云渲染）
├── miniprogram/
│   ├── pages/             # 登录、首页、任务、批次、录音、上传、钱包、独立提现、我的等 10 页
│   ├── utils/             # 请求、WAV 封装、格式化、头像与方言选项
│   ├── tests/run-tests.js # 无微信真机依赖的小程序交互回归
│   ├── app.json / app.wxss# 页面注册、导航与全局设计系统
│   └── config.js          # API 地址、演示入口和录音参数
├── prototype/vendor-workspace/ # Vue 3 供应商标注工作台
├── shiyin/                # 拾音方言采集（Node + Vue），共用 data/chunke.db（sy_ 前缀表）
├── scripts/
│   ├── run.sh             # 本地启动
│   ├── asr_worker.py      # FunASR 离线转写 worker
│   ├── detect_worker.py   # 图片检测 worker
│   ├── loadtest.py        # 只读并发压测
│   ├── test_collection.py # 方言采集端到端回归（临时数据库/媒体）
│   ├── test_payments.py   # 钱包、充值、提现与回调幂等回归
│   ├── test_payment_gateway.py # 支付签名、验签与回调解密回归
│   ├── test_shiyin_qiancheng.py # 拾音导入、千城交付包导出回归（临时数据库/媒体）
│   └── import_datasets.py # KITTI/nuScenes/DAIR 外部数据集一键导入
├── deploy/
│   ├── nginx.conf         # TLS 终止与反向代理
│   └── xr-payment-gateway.Dockerfile # 独立支付网关镜像
├── docs/
│   ├── bid-gap-analysis/  # 招标需求差距分析与演示清单
│   └── 数据标注平台系统研发汇报-差距分析.md
├── data/
│   ├── media/             # 媒体文件（采集运行媒体不入库）
│   ├── backups/           # 运行期备份（gitignore）
│   └── chunke.db          # SQLite（gitignore，首次启动生成）
├── Dockerfile
├── docker-compose.yml
├── requirements.txt
└── README.md
```

---

## 4. 环境要求与依赖分层

### 4.1 必需

| 依赖 | 版本 | 说明 |
|---|---|---|
| Python | 3.10+（推荐 3.12） | 后端运行时 |
| `requirements.txt` | 见文件 | `fastapi`、`uvicorn[standard]`、`python-multipart` |
| 磁盘 | ≥ 10 GB | 数据库 + 媒体文件 |
| 内存 | ≥ 2 GB | 纯标注流程；点云/大视频建议 8 GB+ |

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 4.2 准必需（影响音视频与图片预处理）

| 依赖 | 用途 | 安装 |
|---|---|---|
| ffmpeg | 音视频转码、抽帧、16k 单声道转换、降噪、长音频切分 | `apt install ffmpeg` / `brew install ffmpeg` |
| `rapidocr_onnxruntime` | OCR 算子真实识别 | `pip install rapidocr_onnxruntime` |
| `opencv-python-headless` | SAM 类分割（GrabCut/区域生长）、图像预处理 | `pip install opencv-python-headless` |

未安装时对应接口会返回明确错误或降级说明，其余功能不受影响。

### 4.3 内置轻量 AI（推荐：单机 CPU 即可，生产环境默认采用）

`app/ai_builtin.py` 提供不依赖 torch / 外部 worker 的真实推理，2 核 4G 的云主机即可运行：

| 能力 | 引擎 | 依赖 | 模型文件（放在 `data/models/`，可用 `CK_MODELS_DIR` 覆盖） |
|---|---|---|---|
| 图像检测（图片预识别、视频抽帧检测） | YOLOv8n · ONNX Runtime，COCO 80 类自动映射到项目业务类 | `onnxruntime`、`opencv-contrib-python-headless==4.10.0.84` | `yolov8n.onnx`（由 `yolo export format=onnx imgsz=640` 导出，约 12 MB） |
| 语音识别（带时间戳分段、情感/事件标签） | SenseVoice · sherpa-onnx + Silero VAD 切分 | `sherpa-onnx`、ffmpeg | `silero_vad.onnx`、`sense-voice/model.onnx`、`sense-voice/tokens.txt`（sherpa-onnx 发布的 int8 版，约 230 MB） |
| 视频目标跟踪 | OpenCV CSRT（跟踪到指定秒数，自动生成关键帧） | 同上 | 无 |
| 点云加载 | numpy 解析 .bin / .pcd / .ply / .txt，工作台内置地面滤除 + 聚类 + PCA 预标注 | `numpy` | 无 |
| 文档文本抽取（PDF 问答） | pypdf | `pypdf` | 无 |

```bash
pip install onnxruntime sherpa-onnx "opencv-contrib-python-headless==4.10.0.84" pypdf
```

模型缺失或依赖未装时，对应按钮会返回明确提示（不会伪造结果）；`GET /api/ai/status` 可查看各引擎就绪状态。`/api/tasks/{id}/prelabel` 优先走内置引擎，仅在内置引擎不可用时才回退到下面的外部 worker。

### 4.4 可选（外部 AI worker 与集成）

| 能力 | 依赖 | 说明 |
|---|---|---|
| 语音转写 / 说话人 / 重叠检测 | 独立 FunASR venv + Paraformer/CAM++ 权重 | 见 `app/prelabel.py`、`scripts/asr_worker.py` |
| 图像检测 | `torch`、`transformers`（Grounding DINO）、`ultralytics`（YOLOv8n） | `scripts/detect_worker.py` |
| 重叠发言 ONNX | `onnxruntime`、`numpy` | 模型路径见 `app/overlap.py` |
| 大模型问答/润色 | 本机 Ollama（默认 `127.0.0.1:11434`）或任意 OpenAI 兼容服务 | 未配置时 LLM 类算子明确报错 |
| S3 / MinIO 存储 | `boto3`（未列入 requirements.txt） | 使用对象存储时需额外安装 |
| 外部标注引擎 | CVAT / Label Studio / labelU | 仅外链与健康探测，不装则显示离线 |

> **注意**：`app/prelabel.py` 与 `app/overlap.py` 中的 FunASR 解释器路径、模型目录为开发机绝对路径。部署到新环境前，请将这些常量改为目标机器的实际路径（或通过环境变量/配置项统一管理）。未配置时语音/图像预识别会明确提示不可用，不影响人工标注。

---

## 5. 快速开始

### 5.1 本地启动

```bash
git clone https://github.com/honghaifeng/chunke-label-platform.git
cd chunke-label-platform

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# 方式一：脚本启动（默认 127.0.0.1:8100）
bash scripts/run.sh

# 方式二：直接运行
uvicorn app.main:app --host 127.0.0.1 --port 8100 --reload
```

首次启动会自动创建 `data/chunke.db`，写入 schema、角色、演示项目与演示任务。浏览器打开 `http://127.0.0.1:8100`。

### 5.2 Docker 部署

```bash
# 仅应用
docker build -t chunke/label-platform:1.0.0 .
docker run -d --name chunke-label -p 8100:8100 \
  -v "$PWD/data:/app/data" \
  chunke/label-platform:1.0.0

# 应用 + Nginx TLS（证书放 deploy/certs/{fullchain.pem,privkey.pem}）
docker compose up -d --build
```

`docker-compose.yml` 中 Nginx 暴露 `8080`（HTTP 跳转）与 `8443`（HTTPS），反向代理到应用 `8100`；已内置 HSTS、X-Content-Type-Options、X-Frame-Options、Referrer-Policy 与 2G 上传上限。

### 5.3 体验账号

密码均为 `chunke123`（生产环境请立即修改）：

| 账号 | 平台角色 | 登录入口 | 说明 |
|---|---|---|---|
| `admin` | platform_admin | `#/admin/dashboard` | 平台管理员，可进入管理平台 |
| `honghaifeng` | platform_admin | `#/admin/dashboard` | 平台管理员 |
| `tb_admin` | tenant_admin | `#/tenant/dashboard` | 租户管理员（T20261111-01），仅管理本租户 |
| `liuxiao` | project_manager | 项目平台 | 项目经理，管理所辖项目 |
| `wangmin` / `liqiang` | annotator | 项目平台 | 标注员，仅见分派任务 |
| `zhoulan` | reviewer | 项目平台 | 质检员，仅见待质检任务 |
| `acceptor` | acceptor | 项目平台 | 验收员（陈静），仅见待验收任务 |
| `client` | client | 项目平台 | 客户只读 |

> 验收员演示账号 `acceptor` 仅授予语音客服与 v4 演示项目的验收角色，用于走通「质检通过 → 待验收 → 验收」闭环；生产环境请修改默认口令或停用。

### 5.4 重置本地数据

```bash
rm -f data/chunke.db data/chunke.db-* data/tmp/*
# 重启服务，自动重建种子数据
```

---

## 6. 生产部署

以下为经过验证的单机部署拓扑：**应用机（内网）+ 网关机（公网，Nginx Proxy Manager 终结 TLS）**。也可将应用与 Nginx 部署在同一台机器。

### 6.1 拓扑

```text
用户浏览器
   │ HTTPS 443
   ▼
┌──────────────────────────────┐
│ 网关机 / Nginx Proxy Manager │  公网 IP <GATEWAY_IP>
│ 80 → 443 跳转，LE 证书        │
└──────────────┬───────────────┘
               │ HTTP 8100（内网）
               ▼
┌──────────────────────────────┐
│ 应用机 / uvicorn + SQLite    │  内网 IP <APP_SERVER_IP>:8100
│ /opt/chunke-label-platform    │
└──────────────────────────────┘
```

### 6.2 应用机准备

```bash
# 以 Ubuntu 22.04 为例
sudo apt update
sudo apt install -y python3 python3-venv python3-pip ffmpeg nginx-common

sudo mkdir -p /opt/chunke-label-platform
sudo chown "$USER":"$USER" /opt/chunke-label-platform
cd /opt/chunke-label-platform

# 上传/克隆代码后
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

### 6.3 systemd 托管

创建 `/etc/systemd/system/chunke-label.service`：

```ini
[Unit]
Description=Chunke Label Platform
After=network.target

[Service]
Type=simple
User=chunke
Group=chunke
WorkingDirectory=/opt/chunke-label-platform
Environment=PYTHONUNBUFFERED=1
Environment=TZ=Asia/Shanghai
# 建议设置固定主密钥，避免迁移机器后已加密凭据失效
Environment=CK_SECRET_KEY=<RANDOM_32_BYTES_HEX>
ExecStart=/opt/chunke-label-platform/.venv/bin/uvicorn app.main:app \
  --host 127.0.0.1 --port 8100 --workers 1
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now chunke-label
sudo systemctl status chunke-label
curl -s http://127.0.0.1:8100/health
```

> 除非已迁移到 PostgreSQL 并完成多进程测试，否则保持 `--workers 1`。SQLite 写并发与内存内缓存均按单进程设计。

### 6.4 网关反代（Nginx Proxy Manager）

1. **Proxy Host**：Forward Hostname/IP 填 `<APP_SERVER_IP>`，Forward Port `8100`，开启 **Block Common Exploits**；如需 WebSocket 也一并开启。
2. **SSL**：选择 Let's Encrypt，勾选 **Force SSL**、**HTTP/2 Support**、**HSTS Enabled**。域名 DNS 的 A 记录需先指向网关公网 IP，并放通 80（HTTP-01 校验）与 443。
3. **Advanced** 粘贴（大文件上传与长任务必需）：

```nginx
client_max_body_size 2g;
proxy_read_timeout 600s;
proxy_send_timeout 600s;

# 媒体支持 Range 拖动播放
location /media/ {
    proxy_pass http://<APP_SERVER_IP>:8100;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
}
```

> NPM 会自动补齐 `Host`、`X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto`。如使用自建 Nginx，请参考 [deploy/nginx.conf](deploy/nginx.conf)（已包含 TLS、Range 播放、`/metrics` 内网白名单）。

### 6.5 端口清单

| 端口 | 服务 | 暴露范围 | 是否必需 |
|---|---|---|---|
| `8100` | 应用（uvicorn） | 内网 / 127.0.0.1 | 必需 |
| `80` | 网关 HTTP（证书校验、跳转） | 公网 | 必需 |
| `443` | 网关 HTTPS | 公网 | 必需 |
| `81` | Nginx Proxy Manager 管理台 | 仅 127.0.0.1 | 必需（不建议公网） |
| `8090` | CVAT（可选外部标注引擎） | 内网 | 可选 |
| `8080` | Label Studio（可选） | 内网 | 可选；与 NPM 的 80/8080 规划冲突时需改端口 |
| `8001` | labelU（可选） | 内网 | 可选 |
| `11434` | Ollama | 仅 127.0.0.1 | 可选 |
| `9000/9001` | MinIO API / 控制台 | 内网 | 可选 |
| `9090` | Prometheus（抓取 `/metrics`） | 内网 | 可选 |
| `3100` | Loki | 内网 | 可选 |

操作系统防火墙只需放通 `80/443`（网关）与应用机上的 `8100`（仅网关来源）。`/metrics` 在 `deploy/nginx.conf` 中默认只允许 `10.0.0.0/8` 与 `127.0.0.1`。

### 6.6 域名、备案与供应商独立站点

- 中国大陆节点的云服务器，域名需完成 **ICP 备案** 后才能正常使用 80/443；未备案时云厂商会拦截 HTTP/HTTPS 访问。
- `label.chunkeai.com` 只用于原春科平台及 `/api/collection/*`、`/collection-admin`；`mark.tmpchunke.com` 只用于仿阿里供应商工作台。不得把供应商 `/login`、`/vendor/*`、`/assets/*` 强行挂到 `label` 下，否则可能覆盖原平台路由和静态资源。
- 两个域名的 DNS A 记录分别指向网关公网 IP，证书分别申请。HTTPS 反代必须传递 `Host` 与 `X-Forwarded-Proto`，媒体路径关闭缓冲以支持 Range。
- 正式域名确定后，在平台「系统设置 → OIDC SSO」中把回调地址配置为 `https://<DOMAIN>/api/auth/sso/callback`（未配置时按当前请求的 `base_url` 自动推导）。
- `VENDOR_PUBLIC_URL` 默认是 `https://mark.tmpchunke.com`，采集后台“进入标注平台”使用该地址；如更换域名，应同时修改环境变量并重启后端。

供应商前端构建与发布：

```bash
cd prototype/vendor-workspace
npm ci
npm run audit:routes
npm run typecheck
npm run build

# 将 dist 发布到 Nginx 容器可见的独立目录；不要覆盖春科平台 app/static
# 示例：宿主机 /opt/nginx-proxy-manager/data/vendor-dist 映射到容器 /data/vendor-dist
rsync -av dist/ /opt/nginx-proxy-manager/data/vendor-dist/
```

`mark.tmpchunke.com` 的独立 server 块应包含以下三类 location；证书文件使用 `mark` 自己申请的证书，不能复用只签发给 `label` 的单域名证书：

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name mark.tmpchunke.com;
    ssl_certificate     /etc/letsencrypt/live/mark-tmpchunke/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mark-tmpchunke/privkey.pem;

    root /data/vendor-dist;
    index index.html;
    client_max_body_size 2g;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;

    location /api/ {
        proxy_pass http://<APP_SERVER_IP>:8100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
    }

    location /media/ {
        proxy_pass http://<APP_SERVER_IP>:8100;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;
    }

    location / {
        add_header Cache-Control "no-store, max-age=0" always;
        try_files $uri $uri/ /index.html;
    }
}
```

修改后执行 `nginx -t` 再 reload。验收时同时检查：`https://mark.tmpchunke.com/login` 返回供应商登录页，`https://label.chunkeai.com/` 仍返回“春科数据标注平台”，避免一次发布影响另一套前端。

### 6.7 首次上线检查

```bash
# 1. 健康检查
curl -fsS http://<APP_SERVER_IP>:8100/health

# 2. 外网 HTTPS
curl -I https://<DOMAIN>/

# 3. 上传上限（应返回 200/201，而非 413）
curl -b cookie.txt -F "file=@big.zip" https://<DOMAIN>/api/import

# 4. 媒体 Range（应返回 206 Partial Content）
curl -I -H "Range: bytes=0-1023" https://<DOMAIN>/media/<demo-file>

# 5. 修改默认口令、开启 MFA、配置 IP 白名单与审计留存
```

---

## 7. 功能详解

### 7.1 多租户平台控制台

入口：`#/console`

- **租户与配额**：租户列表、用户/项目/存储配额与占用百分比，支持在线调整配额。
- **计量计费**：按标注条数计量，配置单价（元/千条）并估算费用。
- **集成同步**：HTTP 端点双向推送/拉取、连通性测试、同步日志。
- **安全合规**：口令策略、会话时长、下载策略、MFA 要求、审计留存。
- **信创与容量**：系统信息、容量快照、备份与版本升级/回滚。
- **文本质检算子**：算子勾选、阈值/权重/自定义词/组合规则与运行结果高亮。

相关接口：`/api/platform/overview`、`/api/tenants/{id}/quota`、`/api/usage`、`/api/billing/policy`、`/api/integrations*`、`/api/monitoring/*`。

### 7.2 组织、角色与任务级权限

- 平台角色：`platform_admin` / `tenant_admin` / `project_manager` / `annotator` / `reviewer` / `acceptor` / `client`
- 项目角色：`manager` / `annotator` / `reviewer` / `acceptor` / `viewer`
- 自定义角色与权限点：`GET/PATCH /api/roles`、`GET /api/rbac/matrix`；仅平台管理员可修改全局矩阵
- 任务级授权：`GET/POST/DELETE /api/tasks/{tid}/roles`，同一用户可在不同任务中担任标注员、质检员或验收员
- 租户成员：`tenant_members` 维护用户与租户的多对多关系，租户切换只允许已加入的租户
- 数据范围在 SQL 层过滤：标注员仅本人任务、质检员仅待质检任务、验收员仅待验收任务、项目经理仅本项目；租户管理员自动拥有本租户全部项目视角

组织与用户：`GET /api/org/tree`、`PATCH /api/org/users/{uid}`、`POST /api/members`、`PATCH /api/members/{uid}`、`POST /api/members/import`（CSV 上传）、`POST /api/members/import-batch`（JSON 批量）。

上下文与租户：`GET /api/context` 返回当前入口空间、租户、组织/团队、项目与待办计数；`GET /api/tenants/switchable`、`POST /api/tenant/switch` 用于切换已加入租户。

### 7.3 数据集与作业中心

- 导入：文件、ZIP、URL、FTP、HDFS、S3/MinIO 兼容源；大文件分片上传与断点续传。
- 版本：快照、逐条 diff、回滚、内容哈希。
- 生命周期：归档、恢复、软删除、回收站。
- 预处理：音频 16k 单声道/降噪、视频抽帧与转码、去重。
- 异步作业：进度、阶段、错误日志、取消、下载。

接口：`/api/import`、`/api/import/url`、`/api/datasets*`、`/api/jobs*`、`GET/POST /api/datasets/{ds_id}/versions`。

### 7.4 任务大厅与任务包

- 任务大厅按项目/模态/优先级筛选，支持勾选领取与整包领取。
- 任务包支持按包分配、提交、质检与包级退回。
- 返工历史：`GET /api/tasks/{tid}/rework-history`。
- 条件工作流：`/api/workflows`，可按条件路由到不同模板与质检策略。

接口：`/api/task-hall`、`/api/task-hall/claim`、`/api/task-packages*`。

### 7.5 模板编排与模板驱动表单

入口：`#/templates` → 模板编排器。

- 组件类型：容器、分栏、单行/多行文本、单选、多选、下拉、标签、时间戳、不定项、多时序对齐、图片、音频、视频、PDF、表格、代码块、LLM 生成。
- 支持最多 5 层嵌套、组件 ID 去重、`props`/`columns`/`language`/`model`/`accept` 等属性校验。
- 版本升版与灰度投放：按任务哈希命中灰度，未命中按空白表单展示。
- **模板驱动表单**：工作台按任务模板自动渲染字段，支持必填校验、媒体文件选择、表格编辑、代码块、LLM 提示，保存回写标注 `extras.form`。

接口：

```text
GET  /api/templates                         模板列表
GET  /api/templates/{tid}/layout            组件树 + 组件类型目录
PUT  /api/templates/{tid}/layout            保存编排（bump=true 升版）
GET  /api/tasks/{tid}/form                  按任务解析模板、灰度与已填值
POST /api/tasks/{tid}/form                  保存表单值
```

### 7.6 多模态工作台

| 模态 | 能力 |
|---|---|
| 图片 | 矩形/多边形/圆形/自由曲线画布直绘（顶点拖拽、RDP 简化），画笔/填充/橡皮擦分割实例（PNG 位图 + 类别异色），关键点骨骼连线与「复刻关键点」，整图分类与场景属性，缩放/WASD 平移/旋转/镜像/多图对比，多边形合并拆分，SAM 交互分割、OCR 区域、开放词检测，OCR 转写校对（字符级高亮） |
| 音频 | **拉框式语音标注**（对齐产线体验）：轨道空白处拖拽新建拉框，块体拖动/边缘拉伸/点选编辑；段状态流转（待标注斜纹→草稿→已标注实色）+ 已标注/草稿/待标注统计 + 「下一个待标注/草稿」导航 + 状态/说话人/AI 筛选；全图缩略图（视窗拖动/点选定位）、缩放滑杆（−/+/100%/全长）、循环播放、逐说话人连播、撤销/重置重做、方言辞典（命中提示规范读法一键替换）、作业规则页签、全部转写框点击跳转；转写段卡内直编 + 聚焦编辑器（说话人/情绪/强度/语种/发音/事件） |
| 视频 | 逐帧框、关键帧插值、复制上一帧、**内置自动跟踪**（前两关键帧匀速运动估计传播，可接 `operator.track.url`）、0.5–2 倍速、逐帧/10 帧跳转、行为区间（主体+起止帧）、视频分类与属性 |
| 文本 | 字符级 span、嵌套实体（父子层级）、词性、层级分类、情感极性与强度、A/B 语义匹配、**内置实体预识别**（词典 NER，AI 标记供确认）、文本质检 |
| 点云 | **three.js r160 透视渲染**：轨道/平移/缩放、地面网格；3D 框画布放置与把手拖拽（角点拉伸/顶柄调高/前柄旋转/复制参数）；框选/多边形分割（RLE 索引、语义/实例着色）；车道线多点折线与复用；ROI 裁剪 + 强度筛选；**2D 相机双视图联动 + 标定投影（含点云投影开关）**；**内置 AI 预标注**（聚类 + PCA 拟合，置信度可核对）；4D 帧序列时间轴（快照/播放/逐帧写入）；场景分类；二进制 PCD/BIN/PLY 解析 |
| LLM | 问答对生成/采纳、多轮对话、偏好排序、评分、润色、视觉语言 |
| 多模态 | 图/音/视频与文本配对、A/B 时间区间与区域、同步定位/播放、偏差提示 |
| PDF | 文档区域、OCR 字段映射、问答生成、多算子对比与来源标注 |

扩展标注统一保存到 `annotations.extras`：

```json
{
  "events": [{ "start": 1.2, "end": 3.4, "label": "跌倒", "score": 0.88 }],
  "polygons": [{ "label": "商品", "points": [[0.1,0.2],[0.4,0.2],[0.4,0.6]], "holes": [] }],
  "ocr_regions": [{ "page": 1, "bbox": [0.1,0.1,0.5,0.2], "text": "巡检记录", "conf": 0.93, "field": "title" }],
  "pairs": [{ "a": "图像A", "b": "文本B", "verdict": "match", "a_start": 1.0, "a_end": 2.5, "b_start": 1.2, "b_end": 2.8 }],
  "dialog": [{ "role": "user", "content": "如何清洗数据？", "turn": 1 }],
  "ratings": [{ "dimension": "准确性", "score": 9 }],
  "polish": [{ "original": "原文", "polished": "润色后", "style": "简洁", "accepted": true }],
  "form": { "组件ID": "值" }
}
```

接口：`GET/POST /api/tasks/{tid}/annotation/extras`、`/api/tasks/{tid}/annotation/history`、`/api/tasks/{tid}/tracks`。

### 7.7 交互式算子

统一入口：`POST /api/operators/run`

```json
{ "task_id": 16, "operator": "sam", "input": { "boxes": [{ "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4 }] } }
```

| 算子 | 能力 | 外部服务配置 |
|---|---|---|
| `sam` / `segment` | 框/点/混合提示、正负样本、多实例、可编辑多边形与孔洞 | `operator.sam.url` |
| `ocr` | 区域 OCR、置信度、字段映射、平均置信度 | `operator.ocr.url` |
| `track` | 前向/后向/双向传播、`max_gap` 断轨、轨迹合并、步长/时长 | `operator.track.url` |
| `qa` | 文档问答生成、抽取式答案 | `operator.qa.url` |
| `llm` | 文本润色/生成（简洁/学术/口语） | `operator.llm.url` |
| `asr` | 语音转写（本地 FunASR 或外部） | `operator.asr.url` |
| `open_vocab` | 开放词检测 | `operator.open_vocab.url` |

多算子问答对比：`POST /api/qa/compare`，并排返回「内置抽取式 / 模板生成 / 外部模型」结果与来源 `start/end`。

未配置外部地址时返回 `provider=builtin` 与 `note` 字段，说明当前为降级结果；完全无可用实现时明确报错。

### 7.8 智能质检

- 算子：错别字/拼写、标点规范、语法与句式、Markdown/HTML、LaTeX 公式。
- 规则配置：启用开关、错误/警告权重、通过阈值、最大问题数、自定义词、组合规则。
- 结果字段：`level`、`op`、`message`、`start`、`end`、`suggestion`、`score`、`passed`、`breakdown`、`weights`。
- 前端按字符位置高亮原文，结果表展示级别/算子/位置/建议/说明。

接口：

```text
GET  /api/qc/rules                 读取质检规则
PUT  /api/qc/rules                 保存质检规则
POST /api/qc/operators/run         对文本运行质检算子
GET  /api/qc/operators             算子目录
```

### 7.9 集成、监控与安全

- **双向集成**：`/api/integrations` 增删改查、`/test` 连通性、`/push`、`/pull`、入站 `/api/integrations/inbound`。
- **监控**：`/metrics`、`/api/monitoring/summary`、Prometheus/Loki/数据湖地址可配置，支持手动推送指标。
- **备份与升级**：`/api/ops/backups`、`/api/ops/backup`、`/api/ops/backups/{bid}/restore`、`/api/ops/version`、`/api/ops/upgrade`、`/api/ops/rollback`。
- **认证**：PBKDF2 口令、HttpOnly Cookie 会话、TOTP MFA、OIDC SSO、SCIM 2.0、API Key。
- **数据保护**：IP 白名单、媒体短时 Token、下载策略、全屏水印、审计 CSV 导出、TC609 证据包。

### 7.10 质检与验收闭环

任务状态机：

```text
待标注 pending → 标注中 annotating → 待质检 submitted → 质检中 review
      → 待验收 review_done → 已完成 done
                ↑ 驳回                    ↑ 验收驳回
                └──────── 标注/质检 ───────┘
```

- 质检通过（含免检自动通过）不再直接完成，而是进入 `review_done`，由验收员确认交付质量。
- 验收通过进入 `done`；验收驳回回到 `annotating`（需重标）或 `review`（仅需复检）。
- 每次验收写入 `acceptance_records`；每次驳回可勾选错误类型，写入 `qc_records.error_types`。
- 验收员只能看到 `review_done` 任务；普通标注员/质检员无法调用验收接口。

接口：

```text
GET  /api/acceptance                 待验收队列
POST /api/tasks/{tid}/accept         验收：{ "result": "approved|rejected", "comment": "", "target": "annotating|review" }
POST /api/tasks/batch-review         批量质检：{ "task_ids": [], "result": "approved|rejected", "score": 90, "comment": "", "error_types": [] }
POST /api/tasks/batch-accept         批量验收：{ "task_ids": [], "result": "approved|rejected", "comment": "", "target": "annotating|review" }
GET  /api/quality/error-types        驳回错误类型分布
```

### 7.11 生产线能力（语音赛道）

- **时长配额任务包**：`task_packages.quota_minutes/used_minutes` + `tasks.est_minutes`（音频任务按时长自动回填）；任务大厅展示「目标时长/已分配/剩余」，领取时校验并扣减，超员拒绝并给出原因。
- **双轨计价**：`billing.mode = per_item | per_hour`，平台控制台分别维护元/千条与元/小时单价，用量看板统计已完成时长。
- **长音频切分工序**：作业中心「长音频切分」上传音频按固定时长切成子任务（wav 原生，其余走 ffmpeg），自动携带时长，可专人切分、分轮标注。
- **考试门禁**：项目级可选开关（默认关）；`exam_papers/exam_records` 试卷与成绩，运营服务「上岗考试」页签管理/应考；开启后未通过考试的任务大厅领取被拦截。
- **申诉仲裁**：验收驳回后标注员可申请仲裁（任务挂起 `appeal` 态、标注锁定），平台/项目经理仲裁「维持驳回/改判通过」，全程留痕并通知双方。
- **错题本**：`/api/my/errors` 把 `qc_records.error_types` 按人聚合（管理角色可查团队成员），「我的错题/团队错题」页支持跳转任务复盘；`?square=1` 提供团队匿名「错题广场」（错误类型分布 + 全员近期错题，仅管理角色可见），把质量数据沉淀为培训素材。
- **段级工作明细**：质检可选择「问题段定位」记录到段（`qc_records.item_index`），「明细」弹窗展示每段的起止/文本/质检结论/意见。
- **AI 助手**：右下角悬浮气泡，读取当前任务的规范模板与历史质检意见做检索式问答；配置 `operator.llm.url` 后切换真实大模型。

### 7.12 标注规范模板库与违规预警

- **规范模板库**：模板中心「标注规范模板库」支持创建/编辑可复用规范（适用模态 + 条文 + 示例截图/PDF 附件），并可绑定到项目（`PATCH /api/projects/{pid}` 的 `spec_id`）。
- **工作台实时展示**：图片/语音工作台右侧常驻规范面板，逐条展示规范要点，示例图点击放大。
- **违规即时预警**：保存标注时自动运行项目规则引擎（`quality_rules`），响应携带 `violations` 并在工作台顶部弹预警条；提交时若有 error 级违规返回 `428 confirm_required`，确认后可 `force` 强制提交交由质检复核。

### 7.13 外部数据集导入

`scripts/import_datasets.py` 把本机已下载的公开数据集一键导入为标注任务（幂等，按项目+任务名去重）：

```bash
python3 scripts/import_datasets.py --root /data/datasets --only all
```

| 数据源 | 目标项目 | 说明 |
|---|---|---|
| `kitti_image` | 城市治理-人车流量检测 | KITTI object/training 图片 + label_2 二维真值框（AI 预识别 + 部分人工确认） |
| `kitti_lidar` | 智驾-点云目标标框 | velodyne 点云（3 万点）+ 标定矩阵精确换算 3D 框 + 同帧相机图（双视图投影联动） |
| `nuscenes` | 智驾-点云目标标框 | nuScenes mini LIDAR_TOP 点云，按微秒时间戳匹配 CAM_FRONT 图作为附件 |
| `dair` | 城市治理-人车流量检测 | DAIR-V2X-C（需镜像包含图像文件；仅标注包的镜像会自动跳过） |

### 7.14 结算中心

按项目与周期把已交付任务汇总成结算单，完成「产能—质量—收入」闭环：

- **可结算口径**：任务 `status='done'` 且最新验收非驳回，未被其他结算单锁定（`settlement_items` 唯一锁定）；无验收记录的任务按 `updated_at` 兜底计入周期。
- **双轨计价**：金额随平台计费策略自动计算——`per_item` = 条数 × 元/千条 ÷ 1000；`per_hour` = 合计 `est_minutes` × 元/小时；创建时可覆盖单价，计费模式快照进结算单（`mode` 列）。
- **状态机**：`draft（草稿）→ confirmed（已确认，明细锁定）→ paid（已支付）`；草稿可删除并释放明细任务，已支付留痕 `paid_at`。
- **权限**：创建/确认为租户管理员或项目经理；支付为平台/租户管理员；列表与明细对执行类角色（标注/质检/验收）不可见。
- 接口：`GET /api/settlements/preview`（可结算预览+预估金额）、`GET/POST /api/settlements`、`GET /api/settlements/{sid}`、`POST /confirm`、`/pay`、`DELETE`；创建时明细写入失败自动回滚结算单（事务安全）。

### 7.15 邀请制注册与审批

平台不开放自由注册，新成员凭邀请码加入组织：

- **两种模式**：`direct` 注册即入组织（租户/组织/团队/角色按邀请预置）；`approval` 先注册账号，管理员在「成员管理 → 邀请与审批」通过后才分配组织，全程通知留痕。
- **邀请管理**：租户/平台管理员创建邀请（角色/方式/姓名/备注/有效期 7 天），生成 `#/join?token=` 链接与 12 位邀请码，支持复制、取消；待审批申请人单独置顶成队列。
- **注册入口**：登录页「邀请注册」Tab，支持邀请链接直达预填；注册接口校验邀请有效性（存在/未使用/未过期）、账号唯一性与密码复杂度策略，成功后自动登录。
- 接口：`POST /api/invitations`、`GET /api/invitations`、`POST /api/invitations/{id}/cancel`、`POST /api/invitations/{id}/decide`、`POST /api/auth/register`。

---

## 8. 演示路径

三大基础场景（语音 / 图片 / 文本）已预置真实演示数据，登录 `wangmin` 即可在「我的任务」中直接标注：

| 场景 | 项目 | 演示任务 | 演示点 |
|---|---|---|---|
| 语音 | 语音-客服话术质检 | 客服来电-20261123-001/002 | 波形播放、FunASR 预识别、分段转写、说话人/情绪/事件、业务分类 |
| 图片 | 城市治理-人车流量检测 | 路口抓拍-曼哈顿-001 等 | 画布直绘多边形/分割/关键点、Grounding DINO 预识别、名称下拉、CSV 导出、类别筛选、整图分类 |
| 文本 | 文本-用户评论标注 | 评论标注-0001/0002 | 语料自动加载、嵌套实体、预识别实体、情感极性/强度、层级分类、语义匹配 |
| 语音工作台 | 拉框标注列表页 | 「我标注中的任务」「待领取任务池」 | 时长/共 N 框/已标注/待标注、继续标注、一键领取、草稿实时保存 |
| 3D 点云 | 智驾-点云目标标框 | kitti-点云-000006 等 | three.js 透视渲染、双视图 2D 投影联动、AI 预标注、框拖拽/分割、4D 帧序列 |

多模态演示项目：`demo-v4-multi`（演示-视频/文档/大模型/多模态）

| 任务 | 模态 | 演示点 |
|---|---|---|
| 16 | 视频 | 事件区间时间轴、逐帧框、跟踪方向/断轨/合并、SAM 多实例 |
| 17 | PDF | 模板表单、文档区域、OCR 字段映射、问答对比与来源 |
| 18 | LLM | 问答对、多轮对话、评分、润色采纳、模板表单 |
| 19 | 多模态 | A/B 时间区间与区域配对、双色时间条、同步定位、偏差提示 |

推荐演示顺序（约 15 分钟）：

1. 登录 `admin` → 自动进入管理平台 `#/admin/dashboard`，查看平台总览、租户与 RBAC 矩阵。
2. 切换到 `tb_admin` 登录 → 租户平台 `#/tenant/dashboard`，展示本租户项目/团队/成员与租户切换器。
3. 切换到 `wangmin` 登录 → 项目平台 `#/project/1/dashboard`，展示“我的任务/任务大厅”。
4. 基础场景三件套：打开「客服来电」任务演示波形与预识别；打开「路口抓拍-曼哈顿」演示人/车画框与 AI 预识别；打开「评论标注-0001」演示实体高亮与情感标注。
5. 平台控制台 → 租户配额、计量计费、安全合规基线。
6. 模板中心 → 打开任一模板编排器，展示组件库、嵌套、灰度与版本。
7. 任务中心 → 打开任务 16，演示时间轴、SAM 与跟踪参数。
8. 打开任务 17，演示 PDF 区域、OCR 字段映射、问答对比。
9. 打开任务 18，演示问答对、多轮对话、润色采纳。
10. 打开任务 19，演示跨模态配对与同步定位。
11. 平台控制台 → 文本质检算子，输入 `这个帐号登陆失败,,请检查.` 运行，展示得分、位置与高亮。
12. 质检驳回：勾选“漏标/框选偏差”等错误类型，展示质检页错误类型分布。
13. 验收闭环：质检通过 → 待验收 → `acceptor`（陈静）验收通过进入已完成；验收驳回退回标注/质检。
14. 成员管理 → 批量导入，粘贴 `zhangsan,张三,标注员,chunke123` 演示逐行校验。
15. 运维：监控摘要、备份、审计导出。

### 8.1 供应商工作台高保真原型（可选演示）

`prototype/vendor-workspace/` 是一套 **Vue 3 + Vite + TypeScript + Pinia** 供应商工作台，页面已对接本仓库后端 `/api/vendor/*`，需先启动 FastAPI（8100）。

```bash
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8100
cd prototype/vendor-workspace
npm install
npm run dev          # http://127.0.0.1:5173
```

- 演示账号：`admin` / `chunke123`（平台管理员）、`liuxiao` / `chunke123`（项目经理）。
- 覆盖范围：长音频拉框标注、质检、返修、交付验收、数据统计、错题广场、组织与成员管理、各类配置页，共 47 个路由页面。
- 数据说明：统一走 `/api/vendor/*` 并持久化到 SQLite；`src/mock` 已删除，`npm run audit:routes` 校验 0 mock 残留。
- 验收结果与遗留项：见 [docs/vendor-workspace-roadmap.md](docs/vendor-workspace-roadmap.md)。
- 详细路由清单、目录结构、设计令牌与已知边界见 [prototype/vendor-workspace/README.md](prototype/vendor-workspace/README.md)。

---

## 9. API 摘要

完整 OpenAPI：`GET /docs`（Swagger UI）。

| 分组 | 代表接口 |
|---|---|
| 认证与上下文 | `POST /api/login`、`POST /api/auth/register`（邀请制注册）、`GET /api/me`、`GET /api/context`、`GET /api/tenants/switchable`、`POST /api/tenant/switch`、`GET /api/auth/mfa/*`、`GET /api/auth/sso/start` |
| 任务 | `GET /api/tasks`、`GET /api/tasks/{tid}`、`POST /api/tasks/{tid}/annotation`、`/submit`、`/review`、`/accept`、`GET /api/acceptance` |
| 组织与成员 | `GET /api/org/tree`、`POST /api/members`、`PATCH /api/members/{uid}`、`POST /api/members/import`、`POST /api/members/import-batch` |
| 模板 | `GET/PUT /api/templates/{tid}/layout`、`GET/POST /api/tasks/{tid}/form` |
| 扩展标注 | `GET/POST /api/tasks/{tid}/annotation/extras` |
| 算子 | `POST /api/operators/run`、`POST /api/qa/compare`、`GET /api/operators/catalog` |
| 质检 | `GET/PUT /api/qc/rules`、`POST /api/qc/operators/run`、`GET /api/quality/error-types` |
| 数据集 | `GET/POST /api/datasets`、`/versions`、`/export`、`/import` |
| 任务治理 | `/api/task-hall`、`/api/task-packages`、`/api/workflows` |
| 平台 | `/api/platform/overview`、`/api/usage`、`/api/billing/policy`、`/api/integrations` |
| 运维 | `/metrics`、`/api/monitoring/summary`、`/api/ops/*` |
| 结算 | `GET /api/settlements/preview`、`GET/POST /api/settlements`、`GET /api/settlements/{sid}`、`POST /api/settlements/{sid}/confirm`、`/pay`、`DELETE /api/settlements/{sid}` |
| 邀请与审批 | `POST /api/invitations`、`GET /api/invitations`、`POST /api/invitations/{id}/cancel`、`POST /api/invitations/{id}/decide` |
| 方言采集端 | `POST /api/collection/auth/login`、`/auth/wechat`、`GET /overview`、`GET /tasks`、`POST /tasks/{id}/claim`、`GET /batches`、`POST /batches/{id}/claim`、`GET /assignments/{id}`、`POST /recordings`、`PUT /profile`、`POST /profile/location` |
| 方言采集管理 | `GET/POST /api/collection/admin/imports`、`POST /imports/{id}/publish`、`GET /admin/batches`、`POST /admin/batches/{id}/publish-vendor`、`GET /admin/recordings`、`POST /admin/recordings/{id}/review`、`POST /admin/recordings/bulk-review` |
| 方言币钱包 | `GET /api/collection/payments/wallet`、`POST /payments/virtual/recharge`、`GET /payments/orders/{id}`、`POST /payments/withdraw`、`GET /payments/withdrawals`、`POST /payments/admin/withdrawals/{id}/review`、`/transfer` |
| 支付回调 | `POST /api/collection/payments/virtual/notify`、`POST /api/collection/payments/wechat/notify`；仅接受共享 Token 鉴权的网关回调，订单金额与状态在服务端校验并幂等入账 |
| 开放 API | `/api/v1/*`（API Key）、`/scim/v2/*`（SCIM Token） |

分页与错误约定：列表接口使用 `page`/`limit`，错误统一返回 `{"detail": "..."}` 并带对应 HTTP 状态码。

---

## 10. 配置项

配置写入 `settings` 表，可在平台控制台/设置页维护，也可通过对应运维接口保存。

| 配置键 | 说明 |
|---|---|
| `operator.<name>.url` | 外部算子地址（sam/ocr/track/qa/llm/asr/open_vocab） |
| `qc.rules` | 质检规则 JSON（启停、权重、阈值、自定义词、组合规则） |
| `storage.driver` | 存储驱动：local / s3 / minio |
| `monitor.prometheus_url` / `monitor.loki_url` / `monitor.datalake_url` | 监控与数据湖地址 |
| `brand_name` / `brand_short` / `brand_color` / `brand_logo` | 品牌配置 |
| `watermark` | 界面水印内容 |
| `ip_allowlist` | API 访问 IP 白名单（逗号分隔） |
| `mfa_required` | 是否强制 MFA |
| `media_token_ttl` | 媒体短时 Token 有效期 |
| `log_retention_days` | 审计日志留存天数 |
| `sso_provider` / `sso_discovery` / `sso_authorize_url` / `sso_token_url` / `sso_client_id` / `sso_client_secret` / `sso_redirect_uri` / `sso_default_role` | OIDC SSO |
| `scim_token` / `integration.inbound_token` | SCIM 与入站集成 Token |
| `billing.price_per_k` / `billing.mode` | 计量单价（元/千条）/ 计价模式（per_item、per_hour） |

环境变量：

| 变量 | 说明 |
|---|---|
| `CK_SECRET_KEY` | 凭据加密主密钥；未设置时使用 `data/secret.key`（首次自动生成）。生产环境建议显式设置并妥善备份 |
| `CK_LLM_URL` / `CK_OPENAI_BASE_URL` | OpenAI 兼容大模型服务地址（优先于本机 Ollama 发现） |
| `CK_LLM_MODEL` | 大模型名称 |
| `CK_LLM_KEY` | 大模型服务密钥（Ollama 默认为 `ollama`） |
| `VENDOR_PUBLIC_URL` | 采集管理台“进入标注平台”链接使用的供应商工作台公开地址；默认 `https://mark.tmpchunke.com`，必须与供应商静态站点独立域名一致 |
| `WX_MINIPROGRAM_APPID` | 微信小程序 AppID；默认使用项目配置中的 AppID |
| `WX_MINIPROGRAM_SECRET` | 微信小程序 AppSecret；一键登录、身份绑定和虚拟支付下单必需，严禁提交仓库 |
| `XR_PAY_GATEWAY_URL` | 独立支付网关内部地址，例如 `http://127.0.0.1:8000`，末尾不带 `/` |
| `XR_PAY_GATEWAY_TOKEN` | 主服务与支付网关之间的共享 Token；生产环境使用高强度随机值并定期轮换 |

支付网关独立环境变量：

| 变量 | 说明 |
|---|---|
| `XR_PAY_APPID` | 微信支付使用的小程序 AppID |
| `WECHAT_PAY_V3_MCH_ID` | 微信支付商户号 |
| `XR_TRANSFER_SCENE_ID` | 商家转账场景 ID，默认 `1000`；必须与商户平台实际获批的方言采集酬劳场景一致 |
| `WECHAT_PAY_V3_API_KEY` | 32 字节商户 APIv3 密钥，用于回调资源 AES-256-GCM 解密 |
| `WECHAT_PAY_V3_CERT_DIR` | 商户证书目录，需包含 `apiclient_key.pem` 与 `apiclient_cert.pem` |
| `XR_WECHAT_PUBLIC_KEY_PATH` | 微信支付公钥路径，用于通知 RSA 验签 |
| `XR_WECHAT_VERIFY_SIGNATURE` | 是否强制校验微信支付通知签名；生产必须设为 `true` |
| `XR_PAY_NOTIFY_URL` | 微信支付 APIv3 回调到网关的公网 HTTPS 地址 |
| `XR_COLLECTION_NOTIFY_URL` | 网关转发支付结果到主服务的地址，通常为 `https://<DOMAIN>/api/collection/payments/wechat/notify` |
| `XR_VIRTUAL_OFFER_ID` | 微信虚拟支付 `offerId` |
| `XR_VIRTUAL_APP_KEY` | 正式环境虚拟支付 AppKey |
| `XR_VIRTUAL_SANDBOX_APP_KEY` | 沙箱 AppKey，仅在显式允许沙箱且小程序为开发版/体验版时使用 |
| `XR_VIRTUAL_NOTIFY_TOKEN` | 虚拟支付消息通知 Token |
| `XR_VIRTUAL_ENCODING_AES_KEY` | 虚拟支付加密通知的 43 位 EncodingAESKey；明文通知可不配置 |
| `XR_VIRTUAL_NOTIFY_URL` | 虚拟支付结果转发到主服务的地址，通常为 `https://<DOMAIN>/api/collection/payments/virtual/notify` |
| `XR_VIRTUAL_FORCE_PRODUCTION` | 默认 `true`，强制使用正式虚拟支付；仅开发测试可显式设为 `false` |

> `docker-compose.yml` 中的 `CK_PUBLIC_URL` 目前仅作为部署标注保留；应用本身通过请求头 `X-Forwarded-Proto` / `Host` 推导对外地址。如需固定 OIDC 回调，请在设置中填写 `sso_redirect_uri`。
>
> 支付网关不能仅配置上述变量就直接上线：还需在微信商户平台/小程序虚拟支付后台配置商品、回调地址与证书，并用真实小额订单验证签名、入账、重复通知、提现和失败解冻。

---

## 11. 数据、备份与恢复

- 默认数据库：`data/chunke.db`（WAL），启动时自动迁移与补齐 schema。备份时请同时复制 `chunke.db`、`chunke.db-wal`、`chunke.db-shm`，或先停服再复制。
- 媒体目录：`data/media/`，任务媒体经 `task_media` 关联；支持本地与 S3 兼容存储。
- 备份目录：`data/backups/`（已被 `.gitignore` 忽略）。
- 凭据加密密钥：`data/secret.key` 或 `CK_SECRET_KEY`（不入库）。**丢失密钥将无法解密已保存的第三方凭据。**
- 主要数据表：`tenants`、`tenant_members`、`users`、`orgs`、`teams`、`projects`、`project_members`、`task_roles`、`tasks`、`annotations`、`annotation_versions`、`acceptance_records`、`appeal_records`、`exam_papers`、`exam_records`、`templates`、`template_layouts`、`template_versions`、`spec_templates`、`datasets`、`dataset_versions`、`dataset_items`、`workflows`、`task_packages`、`rework_events`、`qc_records`、`quality_rules`、`settlements`、`settlement_items`、`invitations`、`sessions`、`operators`、`operator_runs`、`integration_endpoints`、`sync_logs`、`secret_vault`、`api_keys`、`security_events`、`capacity_snapshots`。
- 方言采集数据表：`collection_profiles`、`collection_batches`、`collection_batch_items`、`collection_assignments`、`collection_tasks`、`collection_recordings`、`collection_imports`、`collection_import_groups`、`collection_import_items`、`collection_releases`、`collection_vendor_batches`、`collection_wallet_accounts`、`collection_wallet_ledger`、`collection_payment_orders`、`collection_withdrawals`。
- 采集音频、头像、导入包和导出文件位于 `data/media/collection/`，已加入 `.gitignore`。备份业务数据时必须同时备份数据库与该目录；仅复制数据库会丢失原始 WAV 和交付文件。

**手动备份示例**

```bash
# 在线热备（SQLite backup API 也可，这里用 sqlite3 自带命令）
sqlite3 data/chunke.db ".backup 'data/backups/chunke-$(date +%Y%m%d-%H%M).db'"

# 媒体与配置
tar czf data/backups/media-$(date +%Y%m%d).tar.gz data/media
cp data/secret.key data/backups/secret.key.bak
```

平台内也提供 `/api/ops/backup`、`/api/ops/backups`、`/api/ops/backups/{bid}/restore` 的在线备份与恢复能力。

---

## 12. 测试与压测

```bash
# 后端与静态管理台语法检查
python3 -m py_compile app/*.py
node --check app/static/app.js
node --check app/static/pages_v3.js
node --check app/static/pages_v4.js
node --check app/static/collection-admin.js

# 小程序：登录、任务领取、真实 PCM/WAV 封装、失败重传、钱包提现与定位
node miniprogram/tests/run-tests.js

# 采集端到端：导入、多轮发布、领取、录音、机检、返修、导出与供应商交付
# 同时校验：采集通过只生成 pending 标注任务、草稿无标注质检记录、
# 内外部成员隔离、标注员领取与编辑、嵌套采集 WAV 可通过 /media 播放
.venv/bin/python scripts/test_collection.py

# 钱包与支付：金额校验、回调鉴权、幂等入账、冻结、提现、取消与结算
.venv/bin/python scripts/test_payments.py

# 支付网关：RSA 签名/验签、AES-GCM 解密、虚拟币参数和通知
.venv/bin/python scripts/test_payment_gateway.py

# 供应商工作台：路由审计、类型检查与生产构建
cd prototype/vendor-workspace
npm run audit:routes
npm run typecheck
npm run build
cd ../..

# 健康检查
curl -s http://127.0.0.1:8100/health

# 只读并发压测
.venv/bin/python scripts/loadtest.py --base http://127.0.0.1:8100 \
  --user admin --password chunke123 --concurrency 20 --rounds 10
```

采集与钱包回归脚本使用 `data/tmp/` 下的临时数据库和临时媒体目录，结束后自动清理；首次克隆后需先启动一次后端生成本地种子数据库。支付测试使用伪造的测试密钥和临时证书，不会向微信发起真实扣款。小程序测试不依赖微信开发者工具，但发布前仍应使用开发者工具和真机检查 WXML/WXSS 渲染、麦克风、定位、虚拟支付及商家转账能力。

接口冒烟示例：

```bash
# 登录并保存 Cookie
curl -s -c /tmp/ck.jar -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"chunke123"}' \
  http://127.0.0.1:8100/api/login

# 模板表单
curl -s -b /tmp/ck.jar http://127.0.0.1:8100/api/tasks/17/form

# SAM 多实例
curl -s -b /tmp/ck.jar -H 'Content-Type: application/json' \
  -d '{"task_id":16,"operator":"sam","input":{"boxes":[{"x":0.1,"y":0.2,"w":0.3,"h":0.4}]}}' \
  http://127.0.0.1:8100/api/operators/run

# 文本质检
curl -s -b /tmp/ck.jar -H 'Content-Type: application/json' \
  -d '{"text":"这个帐号登陆失败,,请检查.","threshold":80}' \
  http://127.0.0.1:8100/api/qc/operators/run
```

---

## 13. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 上传大文件返回 **413** | 反代默认请求体上限 1 MB | 在 NPM Advanced / Nginx 中设置 `client_max_body_size 2g;`；应用侧无需额外配置 |
| 登录成功但立刻掉登录、接口 401 | 反代未传 `X-Forwarded-Proto`，或 IP 与域名混用导致 Cookie 域不一致 | 统一通过 `https://<DOMAIN>` 访问；确认反代传递 `Host` 与 `X-Forwarded-Proto`；Cookie 为 SameSite=Lax，跨站脚本嵌入不适用 |
| 视频/音频无法拖动进度、返回 200 全量 | 未透传 `Range` 或开启了缓冲 | 反代不要改写 `Range`，`/media/` 关闭 `proxy_buffering`，超时设 600s（参考 [deploy/nginx.conf](deploy/nginx.conf)） |
| 采集音频播放 404 或没有声音 | WAV 实际位于 `data/media/collection/` 子目录，或浏览器仍运行旧版模拟播放器 | 使用最新后端和供应商构建；检查 `/media/<filename>` 返回 200/206 且文件头为 `RIFF`，不要只检查数据库中的 basename |
| 采集审核通过后，供应商任务直接变成待验收 | 把采集质检状态错误映射成标注质检状态 | 正确初始状态为 `pending`、草稿为 `draft`、分段为 `pending`，标注员和质检员为空；运行 `scripts/test_collection.py` 校验，不要手工伪造标注 `qc_records` |
| 质检员登录后看不到任务或接口 403 | 只有平台角色，没有项目成员资格或任务 `reviewer_id` | 先把用户加入项目为 `reviewer`，再通过 `/api/tasks/{tid}/assign` 分派质检员；标注员同理需要 `annotator` 和 `assignee_id` |
| 语音/图像预识别不可用 | `FUNASR_PY`、模型目录（`app/prelabel.py`）、ONNX 模型路径（`app/overlap.py`）仍指向开发机 | 改为目标机实际路径，并确认模型权重已下载 |
| OCR/分割/LLM 算子报错 | 未安装对应依赖或未配置外部服务 | 安装 `rapidocr_onnxruntime`/`opencv-python-headless`，或配置 `operator.<name>.url`；未配置时系统会明确提示而非返回假结果 |
| `database is locked` | 多 worker 或多进程同时写 SQLite | 保持 `--workers 1`；高并发写入迁移 PostgreSQL |
| 端口 8080 被占用 | 与 NPM 的 HTTP 端口或本机其他服务冲突 | 修改 docker-compose 中 Nginx 映射端口，或调整 NPM 端口规划 |
| `GET /metrics` 返回 403 | 白名单限制 | 从 `10.0.0.0/8` 或 `127.0.0.1` 访问，或按需修改 [deploy/nginx.conf](deploy/nginx.conf) 的 `allow/deny` |
| 80/443 无法访问、出现运营商拦截页 | 域名未完成 ICP 备案 | 完成备案，或临时改用已备案域名/IP + 非 80/443 端口 |
| 长任务执行超过 60 秒被断 | 反代读超时过短 | 设置 `proxy_read_timeout 600s; proxy_send_timeout 600s;` |
| 静态页面 404 或白屏 | 直接以子路径部署但未配置前缀 | 本平台默认部署在域名根路径；如需子路径，请在反代做路径重写并同步前端路由 |

---

## 14. 外部依赖与已知限制

**需要外部条件的能力**

- 本地 AI 依赖（演示/生产前安装）：`pip install rapidocr_onnxruntime opencv-python-headless`；LLM 需安装 Ollama 并拉取模型（如 `ollama pull qwen3`），或在系统设置填写 OpenAI 兼容地址 `operator.llm.url`。未安装时对应算子明确报错，不输出伪造结果。
- FunASR 语音转写：需要独立 Python 3.10 venv 与 Paraformer/CAM++ 权重；路径见 `app/prelabel.py` 顶部常量；未配置时不影响其他模态。
- 图像检测：Grounding DINO 需 `torch` + `transformers` 与 HF 缓存权重，YOLOv8n 需 `ultralytics` 与权重文件；部署环境应能访问模型源（内网可用离线权重）。
- S3/MinIO：使用对象存储时需额外安装 `boto3`，并在设置中切换 `storage.driver`。
- 等保三级测评、信创硬件实测、200 用户压测：需在交付环境执行并出具报告。
- 点云渲染/大模型评测等重依赖能力，建议在具备 GPU 的环境部署；无 GPU 时 CPU 可运行，但推理较慢。

**当前限制**

- 单机 SQLite 架构，超大规模并发建议迁移 PostgreSQL 并增加对象存储。
- 视频抽帧与转码依赖本机 ffmpeg；长音频切分对非 wav 格式同样依赖 ffmpeg。
- 点云 AI 预标注为聚类+PCA 真实算法（非模型），作预识别供人工核对；生产精度可接外部检测服务。
- 点云工作台已支持 3D 框交互、点云分割（RLE）、车道线、4D 帧序列与 2D 投影联动；**点级语义分割**与真实连续点云序列（流式 PCD 帧）尚未实现。
- 视频跟踪内置匀速运动估计降级，生产精度可接 `operator.track.url`。
- 多语言已覆盖主流程（导航/登录/工作台/任务中心/状态/常用按钮），深层管理页词条与越南语细粒度校对可在 `I18N` 词典中继续扩充。
- 页面水印已实现；导出 CSV/JSON 文件内嵌水印未实现，避免破坏训练数据格式。
- 批量导入支持 CSV 上传与 JSON 批量；百万级性能、平板适配与私有化安装包需在交付环境专项验证。
- 小程序自动化测试覆盖业务逻辑，不替代微信开发者工具编译和真机渲染；不同机型的安全区、键盘、录音中断恢复、虚拟支付与零钱到账必须专项验收。
- 支付回归不连接真实微信商户环境；上线前仍需完成商户资质、虚拟支付商品、商家转账额度、回调公网可达性和真实小额资金对账。

---

## 15. 安全说明

- **默认口令必须修改**：所有演示账号初始密码均为 `chunke123`，上线前请重置或停用。建议开启 `mfa_required`。
- **Cookie 会话**：HttpOnly + SameSite=Lax，12 小时过期；请始终通过 HTTPS 访问。反向代理需正确传递 `X-Forwarded-Proto`，否则浏览器可能拒绝写入 Cookie。
- **密钥管理**：`CK_SECRET_KEY` / `data/secret.key` 用于加密第三方凭据，务必纳入密钥管理并单独备份，不要提交到仓库。
- **支付密钥**：`WX_MINIPROGRAM_SECRET`、APIv3 Key、虚拟支付 AppKey、商户私钥和网关 Token 只能通过安全的密钥管理或环境变量注入；支付回调生产环境必须验签，内部接口不得暴露公网。
- **网络暴露面**：应用只需对网关开放 `8100`；数据库、模型服务（Ollama 11434）、MinIO、Prometheus、NPM 管理台（81）均不应直接暴露公网。
- **上传与下载**：默认限制 2 GB 请求体；媒体访问支持短时 Token 与下载策略；如需更强隔离，可将 `data/media` 挂载到独立磁盘并限制系统用户权限。
- **审计**：登录、质检、验收、结算、集成同步等关键动作写入审计日志，可通过审计导出与 TC609 证据包留存。
- **公开仓库注意事项**：不得提交生产口令、AppSecret、APIv3 Key、商户私钥、微信支付证书或恢复码。仓库中的演示账号和部署域名仅用于项目配置参考，上线前必须核对并替换；本地数据库、采集媒体、嵌套商务 PDF 和小程序私有配置均已忽略。

---

## 16. License

Proprietary © 杭州春科数据科技有限公司。未经授权不得复制、分发或用于商业用途。
