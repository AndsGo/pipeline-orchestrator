# 变更日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。版本号在 0.x 阶段：次版本 = 一批面向用户的能力，补丁位 = 修复。每条尽量注明它来自哪张真实工单。

## [Unreleased]

## [0.15.0] — 2026-12-30

Phase 3B（提问人级数据权限与可选单人日预算）：基于「零锁死渐进启用 + 三道纵深硬防线 + Web 控制台热配置」，为多团队与高敏数据源接入建立 Per-User RBAC 治理体系：

### 新增
- **提问人级数据权限与可选单人日预算（Per-User RBAC）**（`src/rbac/policy.ts`、`src/rbac/guard.ts`、`src/__tests__/rbac.test.ts`）：
  - `data/rbac.json` 乐观锁热配置（`mtimeMs` 缓存，控制台保存后 daemon 秒级自动生效，无需重启）；
  - 三档运行模式：`off`（默认全放行，零锁死兼容老部署与开源开箱）→ `audit`（影子审计，只记日志不拦截）→ `enforced`（强制拦截）；
  - 四档预设角色：`admin` / `developer`（`project.owner` 自动继承该项目至少 `developer` 权限）/ `operator`（默认）/ `viewer`；
  - 内置 5 组可独立启停与编辑词条的跨境业务敏感数据域模板：`finance_cost`（采购成本与毛利）、`fund_settlement`（店铺资金与回款账户）、`supplier_directory`（核心供应商名录与寻源）、`pii_contact`（买家与供应商隐私联系方式）、`hr_compensation`（薪资与人事绩效）；
  - 可选两级 `dailyBudgetUsd` 单人日预算上限（留空 = 不限额，`unlimitedBudget` / `admin` 免限额；仅在发起新大模型提问前校验，快捷报表、`展开依据`、`/list`、`/status` 等免费功能永远放行，且绝不中途掐断在跑任务）。
- **三道纵深硬防线与全链路挂钩**（`src/daemon/handlers/index.ts`、`src/daemon/handlers/run.ts`、`src/daemon/adhoc.ts`、`src/daemon/runOrchestrator.ts`、`src/daemon/promptAssembly.ts`、`src/daemon/resultDelivery.ts`、`src/daemon/businessRoute.ts`、`src/outbox.ts`、`src/shortcuts.ts`、`src/runner.ts`、`src/engine/codex.ts`、`src/engine/opencode.ts`、`src/engine/index.ts`、`src/adhocLog.ts`、`src/suggestShortcuts.ts`）：
  - 第 1 道：`0ms / 0 Token` 前置确定性硬闸门（指令 → 项目 → 敏感域意图 → 当日累计成本）；
  - 第 2 道：三引擎安全白名单 `PIPELINE_*` 环境变量透传（预留 OS/DB 级分域账号钩子）与 `enforced` 提示词禁区声明；
  - 第 3 道：出件箱导出文件扫描未授权物理列名（如 `standard_price`、`bank_account`），命中即静默销毁不发群并写入 `data/rbac-audit.jsonl`；同时补齐 `adhoc` 留痕的 `requester` 字段。
- **Web 控制台 `#/rbac`（「权限管控」）可视化管理**（`src/console/routes.ts`、`web/index.html`、`web/app.js`、`web/style.css`、`src/__tests__/web.test.ts`）：新增受登录态保护的 `GET / PUT /api/rbac`（乐观锁 `409` / 校验错误 `400`），支持联动群成员下拉一键授权、编辑 5 组内置与自定义敏感域、以及在近期审计台账一键「+ 授权」。

## [0.14.0] — 2026-12-29

Phase 3A（业务效率与成本可观测大盘）：在 `:8377` Web 控制台上线只读业务效率与成本大盘（`#/analytics`），并同步提升高频慢查询推荐器的去噪信噪比：

### 新增
- **Web 控制台业务效率与成本大盘（`#/analytics`）**（`src/console/analytics.ts`、`src/console/routes.ts`、`web/index.html`、`web/app.js`、`web/style.css`、`src/__tests__/analytics.test.ts`、`src/__tests__/web.test.ts`）：
  - 新增受登录态保护的 `GET /api/analytics?days=&project=` 接口，纯只读聚合 `data/adhoc/*.md`（含成功与异常）与 `logs/daemon.log` 尾部遥测（上限 2MB）；
  - 侧边栏新增「效率大盘」视图，支持 `7 / 14 / 30 / 90` 天周期与项目筛选、8 张核心 KPI 卡（总次数/快捷占比、成功率、均耗时/P50/P90、总成本/均价、均轮次/`≥16` 轮占比、进度卡原位率、轮转与超轮次抢救、案例记忆命中）、双栏纯 CSS 每日成本与耗时趋势柱状图、按项目拆解表、高成本/慢查询 Top 10 与可折叠 `shortcuts.json` 候选草案。

### 改进
- **高频慢查询推荐器去噪升级**（`src/suggestShortcuts.ts`、`src/__tests__/suggestShortcuts.test.ts`）：过滤已固化的 `[定时播报 ...]` 任务，并在中文滑窗切词前先剥离「查下 / 分析下 / 这个问题」等整段泛指模板词，显著提升快捷脚本候选精准度。

## [0.13.0] — 2026-12-29

Phase 2（双核热点解耦）：拆解项目内膨胀最严重的 `src/feishu/port.ts` 与 `src/daemon/adhoc.ts`，沉淀渠道无关交互状态机与三段式执行流水线，为多 IM 适配器与 Phase 3 能力叠加扫清耦合障碍（对外行为 100% 保持不变，原导出全部重导出兼容）：

### 架构重构
- **拆解 `FeishuPort`（`1,568` → `676` 行薄门面 + 3 个高内聚模块）**：
  - `src/interaction/pendingStore.ts`（305 行，零飞书 SDK / 卡片依赖）：沉淀渠道无关的 `PendingInteractionStore`、`waitFor`、`allowed` 权限校验、`dedupeKey` 同源去重、`ttlMs` 超时释放与 `tryAnswerByText` 自由文本表决解析（含 `splitTrailingRequest`）；
  - `src/feishu/contextLookback.ts`（491 行）：抽出引用展开、合并转发解析、图片/附件下载（保留 CJK 路径安全删除）、置顶文件拉取与 4 层抗噪回看；
  - `src/feishu/transport.ts`（131 行）：抽出纯飞书消息/卡片投递、`reply_in_thread` 回退群主线、`post` markdown 回退纯文本、原位 `patchCard`、表情回应与出件箱上传；
  - `src/feishu/port.ts`（676 行）：收口为薄门面并采用懒初始化兼容既有 `Object.create(FeishuPort.prototype)` 单测与 `downloadQuotedResource` spy。
- **拆解 `daemon/adhoc.ts`（`837` → `168` 行薄入口 + 3 段流水线，-80%）**：
  - `src/daemon/promptAssembly.ts`（193 行）：只读边界护栏、业务单点/扩查纪律、仓库新鲜度提醒、在线表说明、超轮次抢救与 `composeAdhocPrompt`；
  - `src/daemon/runOrchestrator.ts`（410 行）：`execAdhoc` / `draftRequirementFromChat`，负责并发闸门、目录生命周期、进度卡、新鲜度探测与 3 条弹性重试（超轮次抢救 / 上下文轮转 / 带图降级）；
  - `src/daemon/resultDelivery.ts`（297 行）：`deliverAdhocSuccess` / `deliverAdhocError`，负责结构化归一化、原位卡片替换、在线表子进程写回、指针更新、出件箱拦截与文件投递；
  - `src/daemon/adhoc.ts`（168 行）：仅保留 `runFollowup` 续聊调度与完整向后兼容重导出。
- **新增独立架构单测**：`src/__tests__/pendingStore.test.ts`（零飞书依赖验证交互状态机全部边界）与 `src/__tests__/promptAssembly.test.ts`；全量 `72` 个测试文件（`829` 项测试）100% 通过。

## [0.12.1] — 2026-12-29

基于 `v0.12.0` 首批线上运行观测（21.5 小时 4/4 成功）捕捉到的 3 项细节补丁修复：

### 修复
- **情景案例记忆引用消息兜底召回**（`src/memory/caseIndex.ts`、`src/__tests__/caseIndex.test.ts`）：当用户正文仅含短口语（有效词 `< 2`，如只发「分析下」）时，自动回退从 `【用户引用的消息】` 与 `【本话题楼上刚补充的上下文】` 提取有效业务语义词（仍严格剔除单号与截图占位）。
- **消除 `output-result` JSON 围栏外吞字冲突**（`src/daemon/adhoc.ts`、`src/followup.ts`、`src/__tests__/followup.test.ts`）：统一首轮与续聊提示词，要求待拍板问题必须全部写入 JSON 的 `actions` / `reqOptions`（详细选项放 `detail`），严禁在 JSON 围栏外另起正文列表导致飞书卡片漏显。
- **规避 Bash heredoc 权限踩坑与分库盲查 `ir_module_module`**（`src/outbox.ts`、`src/daemon/adhoc.ts`、`src/__tests__/outbox.test.ts`、`src/__tests__/businessRoute.test.ts`）：在临时探针目录与单点快查第 7 条补充 `python -c` 内联替代路径，并明确独立业务分库通常不含 `ir_module_module`，减少无效探测轮次。

## [0.12.0] — 2026-12-28

Phase 1（真实耗时与成本削减）：在不引入任何外部向量库依赖的前提下，为业务 `/run` 诊断补齐历史案例复用、同库批量探测纪律与高频慢查询离线聚类推荐：

### 新增
- **本地情景案例记忆（零外部向量库）**（`src/memory/caseIndex.ts`、`src/daemon/handlers/run.ts`、`src/__tests__/caseIndex.test.ts`）：在非斜杠指令、非元对话的 `/run` 首轮，按同项目、30 天窗口、非反问/异常兜底且 `evidence` 非空的 `answer` 卡片执行 `0ms` 本地检索；切词前先剥离整段口语模板词、引用块与单号实体，按内容相关度 + 时效加权 + 标题去重注入 Top 1～2 条已核实结论与路径/库表作为排查起点（强制注明须核实当前单据最新状态，支持 `PIPELINE_CASE_MEMORY=off` 关闭）。
- **同库合并只读单脚本探测纪律**（`src/daemon/adhoc.ts`、`src/__tests__/businessRoute.test.ts`）：在业务单点快查与按需扩查护栏中强约束将同一只读库的多表、日志/队列窄窗与 `ir_module_module` 配置核对合并写入 1～2 个结构化只读脚本（落盘 `scratchDir`），禁止拆成 `p1.py`、`p2.py`、`p3.py` 逐表往返。
- **高频慢查询半自动快捷脚本推荐器**（`src/suggestShortcuts.ts`、`scripts/suggest-shortcuts.ts`、`src/__tests__/suggestShortcuts.test.ts`、`package.json`、`scripts/README.md`）：新增 `npm run suggest-shortcuts`（支持 `--days`、`--min-count`、`--min-seconds`、`--project`、`--json`），离线扫描聚类 `data/adhoc/*.md` 中重复的高耗时业务问法，提取 `evidence` / `internalHandoff` 库表线索并输出可评审的 `shortcuts.json` 草案。

## [0.11.0] — 2026-12-28

面向非技术业务人员的「流式进度卡片体感提速、防轮转失忆、代码新鲜度防线、出件箱安全隔离与需求池多维表格闭环」升级：

### 新增
- **流式进度卡片（零刷屏体感提速）**（`src/progress.ts`、`src/engine/process.ts`、`src/runner.ts`、`src/engine/codex.ts`、`src/engine/opencode.ts`、`src/ports.ts`、`src/feishu/card.ts`、`src/feishu/port.ts`、`src/daemon/adhoc.ts`、`src/daemon/handlers/run.ts`、`src/console/playground.ts`、`web/app.js`、`web/style.css`）：跨 Claude / Codex / OpenCode 实时解析 JSONL 工具事件，严格脱敏（仅输出安全意图与脱敏文件名），1.2s 延迟显卡、2.5s 节流与 8s 心跳保活，完成后原位 `patch` 替换为最终结果卡或橙色异常卡，并在 `daemon.log` 记录发卡/刷新/原位替换统计；支持 `PIPELINE_PROGRESS_CARD=off` 开关与 Web 试聊沙箱动态进度卡。
- **防轮转失忆（Rollover 结构化证据与交接锚点保鲜）**（`src/threads.ts`）：在保留普通纯文本 `400` 字符裁剪的同时，为结构化 `output-result` 拆出独立预算（摘要 `400`、已核实依据 `700`、交接锚点 `1200` 字符），并在跨会话交接提示词中强约束：无新相反实证不得推翻前序已核实结论。
- **本地仓库代码新鲜度防线**（`src/repoFreshness.ts`、`src/daemon/adhoc.ts`）：每次非需求 `/run` 前执行只读 `git fetch --quiet --no-tags`（按仓库 10 分钟节流、4 秒超时、绝不触碰工作区与未提交改动，支持 `PIPELINE_REPO_FETCH=off`），发现落后远端分支时向会话注入落后提交数与 `git show origin/<branch>:<path>` 核对提示。
- **出件箱安全白名单与临时探针目录隔离**（`src/outbox.ts`、`src/daemon/adhoc.ts`）：为每轮执行新增独立 `scratchDir` 承载 `.py/.sh/.sql` 临时探针脚本，出件箱执行扩展名与凭据安全拦截（拦截脚本与含凭据文件并静默销毁，不刷群）。
- **需求池多维表格双向同步、交付反馈与 Web 控制台增强**（`src/bitable/client.ts`、`src/bitable/reqSync.ts`、`src/bitable/schema.ts`、`src/daemon/reqFlow.ts`、`src/requirements.ts`、`src/console/routes.ts`、`scripts/req-setup.ts`、`web/app.js`）：支持产品需求池多维表格字段扩展、交付后反馈闭环与控制台需求编辑/状态联动。

### 变更与修复
- **单测数据目录隔离修复**（`src/__tests__/feishu.test.ts`）：将测试运行期的 `PIPELINE_DATA_DIR` 隔离到临时目录，根除单测向生产 `data/outputs/` 写入伪造确认记录的污染问题。

## [0.10.1] — 2026-12-26

跨平台（Linux / macOS / Windows）干净克隆环境与 Ubuntu CI 全绿加固补丁，并同步配套插件仓库 `pipeline-plugin` `v0.16.3` 主干：

### 修复
- **Linux / macOS 工单分支探测去 Shell 化**（`src/implementProgress.ts`）：将 `detectTicketBranch` 与 `ticketArtifactDirs` 的 `git branch --format=%(refname:short)` / `git worktree` 调用由 `execSync` 改为无 Shell 的 `execFileSync` 参数数组直传，彻底消除 POSIX `/bin/sh` 下括号子壳语法报错与 `*<工单号>*` 通配符误展开导致分支识别返回空的问题。
- **全新克隆尚无 `.env` 时的 Web 控制台容错**（`src/console/api.ts`）：`readEnvView`、`readProjectsView` 与 `writeEnvChanges` 在根 `.env` 尚未创建时安全返回 `mtime: 0` 与空项目列表（首次保存自动落盘创建），消除无 `.env` 启动控制台访问 `/api/projects`、`/api/agents` 时的 `ENOENT` 异常。
- **跨平台单测路径与配套 `pipeline-plugin` 主干对齐**（`src/__tests__/requirements.test.ts`、`src/__tests__/hardening.test.ts`）：移除单测中的 Windows 盘符硬编码，统一使用 `os.tmpdir()` / `path.resolve` 跨平台绝对路径；同步合入发布 `AndsGo/pipeline-plugin` `v0.16.3` 主干，确保 `npm run init`、`Dockerfile` 与 Ubuntu Node 20 / 22 CI 全量 `66` 个测试文件（`786` 项测试）开箱全绿。

## [0.10.0] — 2026-12-24

面向外部开发者与开源社区的「30 秒免飞书试聊沙箱、10 分钟交互式接入向导、样板演练仓、容器化常驻与多 IM 端口适配」全链路开箱体验升级（P0 → P2）：

### 新增
- **免飞书本地试聊沙箱与一键启动命令**（`npm run playground`，`src/console/playground.ts`、`scripts/playground.ts`、`web/`）：
  - 无需注册飞书开放平台应用、无需配置 `.env` 飞书凭证，一行命令即可自动准备控制台口令、探测本机已安装的 `claude / codex / opencode` CLI、初始化内置演练仓并在浏览器打开 `http://localhost:8377/#/playground`；
  - 完整实现无飞书依赖的 `DaemonPort`，直接复用真实确定性业务路由、`0ms` 快捷任务脚本、青/橙双色警示卡片、`@本地体验者` 标签、不重跑模型的「展开依据／简洁显示」原位切换、「📝 选择方案转需求（N）」多方案单选拍板、子话题／引用续聊及网页内联 CSV 导出表格预览。
- **交互式初始化向导与飞书权限一键导入清单**（`npm run init`，`src/initWizard.ts`、`scripts/init.ts`、`examples/feishu-permissions.*.json`）：
  - 自动检测（或拉取）平级 `pipeline-plugin`，自动识别本机可用 Agent CLI 并写入默认执行配置；
  - 在线核验飞书凭证并自动列出机器人所在群聊供序号点选（免手查 `oc_xxx`），支持一键选择「业务问答助手」或「全流程研发流水线」模式生成 `.env` 与 `PIPELINE.md` 并自动执行 `doctor` 体检；
  - 提供飞书开放平台可批量粘贴导入的 `minimal.json`（最小问答与卡片权限）与 `full.json`（含在线表格、多维表格看板与云文档归档权限）。
- **内置可审查演练样板仓与业务快捷模板**（`examples/demo-shop/`、`examples/business-assistant/`）：提供带模拟刊登闸门代码、商品/店铺额度快照及 `direct`／`interpret` 双模式快捷脚本的开箱演练项目，手头暂无业务仓也可在 30 秒内跑通导表与代码诊断全闭环。
- **Docker 容器化部署与 GitHub Actions CI**（`Dockerfile`、`docker-compose.yml`、`.github/workflows/ci.yml`）：提供内置多引擎 CLI 与 `pipeline-plugin` 的一键 `docker compose up -d` 常驻编排配置，以及 Node 20 / 22 矩阵自动化类型检查与全量单测流水线。
- **多 IM 平台 Port 适配扩展指南**（`docs/im-port-adapters.md`）：系统梳理 `InteractionPort` 与 `DaemonPort` 双层解耦契约、4 套仓库内参考实现，以及钉钉（Stream 模式）、Slack（Socket Mode）、企业微信三大平台的免公网出站长连接适配蓝图。

### 变更与整理
- **文档体系与示例配置脱敏重构**（`README.md`、`docs/getting-started.md`、`.env.example`）：围绕「L1 业务问答助手 → L2 需求池与故障闭环 → L3 八阶段自主研发流水线」渐进式路径重写首页与快速上手指南；彻底清理 `.env.example` 中的内部占位域名与假项目路径（可选扩展默认注释，防止首次体检误报）。
- **运维脚本分层归档**（`scripts/README.md`、`scripts/internal/`）：将 36 个内部多引擎契约验收探针与早期一次性迁移脚本归档至 `scripts/internal/`，顶层 `scripts/` 与 `package.json` 仅暴露清晰的日常初始化、体检与启停入口。

## [0.9.0] — 2026-12-24

面向非技术业务人员的「一眼扫读卡片、多方案转需求闭环、自动 `@提问人`、抗噪上下文感知与超轮次自动抢救」体验与稳定性升级：

### 新增
- **业务卡片一眼扫读与异常警示头**（`src/output/presentation.ts`、`src/feishu/card.ts`）：支持 `headline` 定性短标题与首句自动提炼标题；异常/拦截/耗尽类结论自动切换橙色警示卡片顶栏；摘要强制「首句加粗定论 + 换行短要点」结构，自动清洗列表重复编号与教用户手敲 `/req` 斜杠命令的冗余文案；精简 `/req` 需求梳理卡片展示并优化多选项排版。
- **多方案转产品需求拍板闭环**（`src/output/records.ts`、`src/daemon/businessRoute.ts`）：当单次诊断存在 2～3 种候选需求方案（`reqOptions`）时，结果卡底部渲染「📝 选择方案转需求（N）」，点击后弹出仅点击人可选的单选拍板卡，选定具体方案后再创建精准需求话题并原位刷新原卡剩余可选状态。
- **结果与报错交付自动 `@提问人`**（`src/feishu/card.ts`、`src/daemon/adhoc.ts`、`src/shortcuts.ts`）：`/run` 诊断、话题续聊、手动快捷任务、需求梳理卡片及执行失败通知在飞书展示层动态 `@提问人`（1 问 1 提醒）；执行前过渡回执与工作日定时无人值守播报保持静默；落盘记录、Web 控制台与多维表格零 `<at>` 标签污染。
- **4 层抗噪上下文按需回看与原消息引用续接**（`src/feishu/port.ts`、`src/daemon/businessRoute.ts`）：
  - 子话题内出现无引用的「分析下上面这个问题／楼上说的」时，按 2 小时窗口与抗噪漏斗（过滤机器人卡片、纯附和表情与斜杠命令）自动补齐最近 3 条同事有效补充与截图；
  - 群主线 15 分钟内无引用追问「这个商品怎么刊登？」等指代句时自动续接本群专属主线会话（严格按群隔离不串台）；显式点出「群里上面／楼上那条…」时按 45 分钟窄窗回看本群主线有效提问；
  - 单次执行完成时同步将用户原提问消息 ID 与被引用消息 ID 绑定至会话映射，后续引用同事原报错消息追问可直接复用已查会话。

### 变更与修复
- **超轮次 `error_max_turns` 1 轮无工具收尾抢救与断点续跑**（`src/runner.ts`、`src/engine/index.ts`、`src/daemon/adhoc.ts`、`src/followup.ts`）：单次诊断触达 40 轮工具上限时，自动 `--resume` 原会话发起 1 轮无工具收尾总结（`noTools: true`、`maxTurns: 2`）直接交付已查明结论；极端未完成场景独立写入 30 分钟 `interrupted-run` 快照（不污染正式会话指针）并给出精准步数上限指引，用户回复「继续／群里上面没有完结的回复继续」自动接回原会话。
- **防反问卡冲掉有效指针与业务知识库跨项目隔离**（`src/daemon/adhoc.ts`、`src/knowledge.ts`、`src/bitable/sync.ts`）：缺主语反问引导卡不再覆盖本群已有的有效业务 `last-run` 指针；业务只读 `/run` 严格隔离跨项目研发规则（如 Go／GitLab MR／前端变异单测）并要求缺主语时 0～1 轮内直接反问；修复中文全角冒号斜杠指令（`/req：…`）与 `/return` 前缀词边界误剥离问题。

## [0.8.0] — 2026-12-23

正式收口 `0.8.0` 系列（含 `rc.1` 多引擎执行配置、`rc.2` 简洁／专业回复展示、`rc.3` Bug 处理闭环），并完成面向非技术业务人员的 `/run` 极简交互与高频任务固化升级：

### 新增
- **默认 `/run` 零模型确定性路由**（`PIPELINE_DEFAULT_ROUTE=run`，`src/daemon/businessRoute.ts`）：自然语言消息 `0ms` 直达问答诊断或话题续聊，不再经过 17 意图模型分类器，杜绝把普通咨询静默误建为 `BUG`／`REQ`／工单并锁死话题；纯寒暄秒回群能力引导卡，需求池盘点查询 `0ms` 直达 `/pool`；诊断结果卡底部提供「📝 转产品需求／🐞 报系统故障」一键升级按钮（自动另开专属话题跟进）。
- **分层项目快捷任务引擎**（`src/shortcuts.ts`、`docs/shortcuts.md`）：平台编排底座与项目领域脚本解耦，项目在 `<repo>/docs/pipeline/shortcuts.json` 声明确定性触发词、零模型脚本与工作日定时槽位（支持 60s 热加载与 `.env` 热覆盖），直出飞书在线表与单张结果卡。
- **分级单点快查与慢 SQL 护栏**（`src/daemon/adhoc.ts`）：`audience: business` 默认启用 `20s` 语句超时与单点止血纪律（禁止自发跨天全表聚合与冗余报告文件，引导按需回复「查影响面／导出同批清单」进入 `45s` 扩查档），并自动过滤纯研发阶段知识噪音。

### 变更与修复
- **简洁结果卡瘦身与单卡合流**：去除卡片重复标题、简洁视图风险与待办最多展示 2 条、`>6000` 字长附件延迟至点击「展开依据」时下发；飞书在线表格作为原位 `📊 打开在线表格` 按钮并入同一张结果卡，历史多页表仅导出首尾最近 4 页以降低耗时。
- **重度会话双维度水位自动轮转**（`src/threads.ts`）：除对话满 6 轮外，单会话累计工具调用达 16 轮（约 `55k` tokens 水位）即在下一句追问时自动携带结构化摘要、`internalHandoff` 交接锚点与绑定在线表轻装切新会话，避开本地量化大模型长上下文吞吐悬崖；遇到 `Prompt is too long` 或带图 CLI `exit 1` 时自动降级重试。
- **结构化输出「宽进严出」容错恢复**（`src/output/presentation.ts`）：提取最后一个 `output-result` 围栏，新增 `recoverOutputResponse` 宽容归一化本地模型常见的单字符串列表、空白数组项、尾随逗号与对象型交接锚点，在严防 `internalHandoff` 外泄与关键风险丢失的前提下彻底消除裸 JSON 降级刷屏。
- **路径脱敏与提示词去重**：用户可见卡片标题、回执与单据记录统一剥离宿主机本地文件绝对路径；修复需求首次访谈提示词重复拼接问题；绑表话题下的身份/模型元问答跳过在线表导出开销。

## [0.8.0-rc.3] — 2026-11-17

### 新增与变更
- Web「问题」与飞书 `/bug` 共用独立 Bug 生命周期，支持分诊、复现、关联修复工单、上线验证、关闭和重开。
- 保留原始反馈、附件、结构化摘要、负责人、严重程度、优先级及操作历史；转需求关联同项目已有需求。
- 修复工单完成仅进入待上线，部署与关闭均需版本和证据；支持 Web 补录修复版本。
- 配套插件 `v0.16.3-rc.3`，新增只读 Bug 调查技能及修复交接规则。

### 可靠性与验证
- 持久化消息幂等、登记恢复和修复预留；旧消息与旧卡片不能推进新轮次，单条恢复失败不阻断服务。
- 62 个测试文件、755 项测试通过，类型检查、隔离 Web 实测、真实 CLI 技能回归及 Astra 最终验收通过。
- 候选版：真实飞书端到端发送和生产部署尚未执行；发布不重启服务。

## [0.8.0-rc.2] — 2026-11-17

### 新增与变更
- 普通问答、需求收集、确认卡和交付总结统一支持简洁／专业展示，全局默认简洁；控制台提供项目与环节覆盖、继承来源、预览及回复记录。
- 同一结果保存摘要和完整材料，切换不重新执行模型或审批；执行开始时冻结展示配置，长材料分卡并保留完整附件。
- 需求收集提炼为带版本的产品卡片，保留原文和补充记录，确认绑定对应版本。
- 配套插件 `v0.16.3-rc.2`，业务摘要保留风险、限制和下一步，完整交接材料不减。

### 修复
- 串行化需求表投影，避免同一需求并发创建重复记录；不明确的创建结果不盲目重建。
- 飞书卡片兼容标题和列表展示；展开失败保留原卡，话题展开不误触发模型。
- 格式异常的模型回复隔离内部交接字段，同时完整保留业务风险与待办。

### 验证与发布状态
- 58 个测试文件、707 项测试通过；类型检查、前端语法检查及隔离 Web 浏览器验证通过；Astra 验收通过。
- 候选版：真实飞书卡片尚未做上线抽验；本次发布不重启生产服务，也不声明新增三引擎真实验收结果。

## [0.8.0-rc.1] — 2026-10-14

### 新增与变更
- Claude Code、Codex 和 OpenCode 共用命名执行配置，可按全局、项目和入口选择；工单与续聊冻结模型、参数和原生身份，在明确阶段边界切换。
- 新任务默认使用 Codex；OpenCode 未指定模型时优先内置免费模型 `opencode/space-bunny-free`，显式模型优先，不自动切换付费模型。
- 控制台支持执行配置及用途验证；使用 `AGENTS.md` 通用规则和 `docs/pipeline/PROJECT-KNOWLEDGE.md` 项目知识，兼容既有 Claude 输入。
- 增加原生调用记录、成本未知状态、恢复与回滚检查，以及三引擎验收脚本和证据。

### 验证与发布状态
- 47 个测试文件、598 项测试、TypeScript 类型检查和前端语法检查通过。
- Claude 和本地供应商 OpenCode 的完整工单及角色证据通过；OpenCode 内置免费模型实际 run JSON 调用通过。
- 候选版：真实 Codex 工单仍受 Windows 原生沙箱阻挡；OpenCode 免费服务拒绝禁用工具或只读探测，完整用途验证未通过；Astra 最终统一验收尚未完成。
- 合并和发布不代表生产部署。详见 `docs/acceptance/2026-10-13-release-closure.md`。

## [0.7.0] — 2026-09-26

### 新增
- **控制台**（挂在 web 服务上，:8377，口令 `CONSOLE_TOKEN`）：内网网页，管环境 / 项目配置并热重载（daemon 10 秒内消费 `data/env.reload`，启动时冻结的键标「需重启」）、一键重启（写停止信号，页面跟踪心跳消失与看门狗拉起）、任务 / 需求 / 文档 / 日志只读、工单暂停与继续、体检。独立进程，看门狗一并守护；daemon 新增 `data/runtime.json` 心跳。设计讨论见 `docs/design/2026-09-25-admin-console.md`。
- 控制台第二轮（产品走查后）：总览首屏「需要你处理」（挂起 / 等回答 / 需求待确认待排期 / 等人工超 3 天）并每 10 秒刷新；任务列表默认隐藏已闭环、需处理排前、带需求标题；负责人从候选人里选（群成员需开通 im:chat.members:read，未开通时列最近 @ 过机器人的人）；文档显示中文名，在途工单的工件从功能分支读取；工件头部元数据剥成一行；日志时间换成本地；侧边栏吸顶修复。

### 变更
- **webhook 与控制台合并为一个 web 服务**（`src/web/`，:8377）：GitLab 评审 `/gitlab`、结果预览 `/preview/`、控制台 `/` 三组路由按配置挂载，缺哪组配置就不挂哪组。常驻从 3 个服务 2 个端口降到 2 个服务 1 个端口，:8378 停用；`start-webhook.*` / `start-console.*` 由 `start-web.*` 取代；`CONSOLE_PORT` / `CONSOLE_BIND` 删除。web 也有停止信号 `data/web.stop`，控制台重启页新增「重启 web 服务」。看门狗带一次性迁移：见到旧 `webhook.pid` / `console.pid` 就停掉旧进程、拉起 web。
- **看门狗计划任务不再弹黑框**：新增 `scripts/register-watchdog.ps1`，动作改为 `conhost.exe --headless powershell.exe …`；`-S4U` 可让任务在无人登录时也运行。已注册的任务在管理员终端跑一次即更新（只换动作，触发器不动）。
- **daemon 与 web 直接 `node --import tsx` 启动**，不经 npm / tsx 命令行：每个服务从 6～7 个进程降到 3 个，各省约 110MB 包装层内存。

### 修复
- 闭环判断漏掉快车道：只认 compound 跑成功，LS-010 / OP-004 这类「快车道闭环」被标成等人工（控制台与群里 /dashboard 同病）；改认「闭环」done 事件（isClosure 挪进 events.ts）。
- 控制台工单成本改用快照台账：事件流早期没记阶段成本，LS-002/003 少算 0+。
- scripts/doctor.ts 第 169 行字符串里混进真换行，体检整个跑不起来。

## [0.4.0] – [0.6.0]

这三个版本发布时没有同步本文件，说明见 GitHub Releases。下面两条是期间合入、此前漏记的：

- **Linux / macOS 进程脚本**：`start-daemon.sh` / `start-webhook.sh` / `start-watchdog.sh` / `daemon-watchdog.sh` / `start-ticket.sh`，与 PowerShell 版行为对应（单实例检查、`.env` 装载、日志轮转、启动核实、停止信号、看门狗的死亡/僵死检测与每日备份）；共用 `_lib.sh`。只用 bash 3.2 特性，Ubuntu 上按功能逐项验证。
- `doctor` 在非 Windows 上检查 cron / 循环看门狗；孤儿进程与重启提示按平台给命令。`.gitattributes` 钉 `.sh` 为 LF、`.ps1` 为 CRLF。

## [0.3.1] — 2026-09-11

### 文档
- 开源化：README 重写，新增 LICENSE（MIT）、CONTRIBUTING、SECURITY、CHANGELOG，`docs/` 下入门 / 配置 / 架构 / 运维 / 排障 / 指令参考六篇，GitHub issue / PR 模板；`.env.example` 补 Codex 引擎相关键；`package.json` 补元数据。

## [0.3.0] — 2026-09-11

### 新增
- **话题只 @ 才触发**：话题里不 @ 机器人的话不触发、不回复，攒着（20 条 / 24 小时）随下一次 @ 一并交给会话或工单；只有能承载文字的指令才取走攒下的话；确认改为表情回应。
- **话题里的文件与图片**：话题里直接甩的文件/图片下载到本地进「攒着」队列；@ 时一律带上群置顶文件。
- **在线电子表格附件夹与嵌图**：会话图片放 `sheet/assets/`，编排器上传到云空间；整格等于图片文件名的直接嵌进单元格。
- **无声退出探针**：`start-daemon` 外层记录 node 退出码、开 `--report-on-fatalerror`（`logs/reports/`），区分「自己崩」与「被外力杀」。

### 修复
- 在线表写回移到子进程——大批量嵌图三次让 daemon 无声退出（0xC0000409）；写回检查点先落盘，子进程收尾崩也按已写回处理。
- 话题里不弹低置信确认卡；停止信号遇挂着的卡片最多等 5 分钟再退。
- 会话话题里分类器猜的 `new` 按续聊处理——同事一句对提示词的意见曾被判成新工单。
- 表情回应用合法的 emoji_type；遇 231003（消息已撤回）不告警。

## [0.2.0] — 2026-09-10

首个正式版本号。此前一直是 0.1.0。

### 新增
- **话题 = 会话**：飞书话题维度的上下文——话题绑会话或工单，回应回到发问处；工单话题默认开，广播复制进话题；30 轮 / 7 天寿命。设计稿 `docs/design/2026-09-09-thread-context.md`。
- **业务受众口吻**（`PIPELINE.md` `audience: business`）：编排器写死的群消息模板改说人话、带「走到第几步」锚与下一步动作。
- **待复核状态门**：阶段回报 `stale_hints` 的知识条目当刻标「待复核」停注入，闭环时发卡定夺（契约 0.12.0）。
- **会话出件箱**：会话要交给人的文件由编排器上传发进群/话题；验收 e2e 截图随结果卡。
- **在线电子表格**：会话表格产物落为飞书在线表，机器人建表、人和会话同写一张；多工作表每页一个 csv。
- 意图识别带上本群最近一次 `/run`，回应它的话判续聊；续聊里要求「建成工单」按对话草拟需求。
- **浏览器 e2e 开关**（`e2e: playwright`）：验收/评审阶段带 Playwright MCP，claude 与 codex 两引擎都接。

### 修复
- runner 提示词改走临时文件 + stdin 重定向——拼进 `bash -c` 命令行超约 8190 字符被截。
- Codex e2e 评审不再同传 `-s` 与 `--approve-for-me`（CLI 判互斥）。
- 看门狗：重启机器后旧 pid 被复用时不再误判 daemon 存活；`start-daemon` 结论用 `*>&1` 捕获。
- 有工单正等着卡片答复时不再提供 followup——开着的卡强于几小时前的 `/run` 指针。
- 结果卡先发、在线表写回后做——写回可能数分钟，人不该盲等。

## [0.1.0] — 2026-08-15 … 2026-09-07（未打 tag 的演进期）

按主题归并，时间正序。

### 2026-08-15 ～ 08-19：入库与守护
- 编排器入库（含单元一改造：四态契约、状态机、飞书端口、事件流）。
- daemon 看门狗：死了拉起，长连接僵死且无在跑会话时重启；守护正式化（计划任务注册、webhook 纳管、备份与日志防膨胀）。
- 业务术语表全链路；度量与治理（评审一次通过率 / 修复轮 / 验收返工）；CLAUDE.md 采纳改走「专用分支 + MR」。
- 阶段会话禁用抢流控的插件层（`config/pipeline-settings.json`）；评审双轴契约 + skill 评估集运行器。
- `/run` 续聊：轻量续聊协议 → 改 `--resume` 真续会话（零信息损失，成本约降十倍）；引用消息、合并转发、引用图片/文件可达。
- 修复：修复轮 `NEEDS_CONTEXT` 三连修（LS-008）；`/run` 提示词钉死中文输出（曾整段韩语进业务群）；`side_effect` 覆盖 git 结构性操作。

### 2026-08-21 ～ 08-26：自续跑、地图、多项目
- implement 执行余量用尽时自动续跑下一批，不再每批等人点「继续」；续跑判据认 worktree 里的台账。
- 未消化的 BLOCK 阻断项不许纯重试（LS-012 三条评审教训）。
- 模型配置：clarify 换 opus、预算 $8→$16；plan 轮数与预算按实测抬到 120/$14；钉住推理档位。
- implement 模型对照实验机制与读数器（`PIPELINE_IMPLEMENT_MODEL`、`scripts/model-experiment.ts`）。
- 能力地图（system-map）：新鲜度判据、注入头、维护脚本、发布覆盖同一篇。
- 多项目：`PIPELINE_PROJECTS` 注册表、从消息文本认项目、全局 `JENKINS_JOB` 不再兜底；`add-project` 向导 + `doctor` 体检。
- 知识库月度老化审计制度化；三项闭环补漏（建单自动附带排查结论、「继续 <工单>」识别、开机中断巡检）。
- 修复：compound 白名单补 Edit + 轮数/预算抬到 100/$8；bitable 工件目录与产物链接从来打不开；知识库搬迁是异步的。

### 2026-08-31 ～ 09-02：群内接入、原型、卡点持久化
- 群内 `/addproject`；项目粘性 `/use` + 群↔项目绑定 `/bind`；开机点名重启前失效的待答卡片（7 天时效护栏）。
- **结果预览**：PRD 确认前生成业务可看的 HTML 原型页（`pipeline-prototype` skill + 预览路由）。
- ONBOARDING 新人上手指南。
- **卡点持久化**：重启后重发未答的卡，而不是无声跳过（此前弹卡前就推游标落盘，「继续」会跳过审批直接写代码）。
- **停止信号文件** `data/daemon.stop`：普通 shell 也能让提权 daemon 在空闲时自退。
- **聊完即建单**：`/run` 对话累积进指针，空 `/new` 由对话草拟需求弹卡确认后建单。
- **瞬时 API 故障自动重试**：529 / 网关 / 连接抖动等 3 分钟重跑一次。
- 修复：提权 daemon 的三处误判（doctor 判活、`-Stop` 假报、看门狗备份被单文件拖垮）；Windows 孤儿 claude 检测改走 `-EncodedCommand`；台账完成行容忍反引号/星号开头（OP-002 1/4 被数成 0/4）；富文本 `/new` 优先按结构化 runs 解析；doctor 检测 `.gitignore` 屏蔽工件目录。

### 2026-09-03 ～ 09-07：项目约定、上线环节、引擎抽象、架构稳固
- **项目流程约定** `docs/pipeline/PIPELINE.md`：同一套流水线按项目走不同的测试 / 验收 / 上线（`testEnv` / `acceptor` / `release`），六个 skill 先读节选。
- **上线环节**：`release-approval` 卡点；合并前拉目标分支干跑合并查冲突；上线后补验卡异步不阻塞 compound；GitLab 合并 405 但已 merged 判成功（LS-015）。
- **执行引擎接口**：claude 原生 + codex 桥接，按 `engine` / `engine.<stage>` 选。Codex 四道坎：严格结构化输出（全属性 required、可选变可空、只剥原本可选字段的 null）、起进程不经 shell、工件写回 worktree、事件如实标引擎。
- **架构稳固**：`runTicket` 拆成 `src/run/` 七模块（647→169 行）；daemon 16 个 case 拆成 `src/daemon/handlers/`，开机巡检与定时任务移入 `boot.ts` / `lifecycle.ts`；runTicket 集成测试夹具（假引擎 + 脚本化端口，7 场景）；指令处理器单测 19 例。
- followup：结果卡 ↔ 会话映射 + 按群续聊指针（引用哪张卡续哪次）；`/re` 撞上过期指针列出上一次问要不要接；引用卡片消息时抽出卡片文字。
- 修复：「全部通过，但是…新需求」不再灌进每项备注；doctor 检测 `.gitignore` 屏蔽 `CLAUDE.md`；停止信号的「空闲」改为无会话在执行。

[Unreleased]: https://github.com/AndsGo/pipeline-orchestrator/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/AndsGo/pipeline-orchestrator/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/AndsGo/pipeline-orchestrator/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/AndsGo/pipeline-orchestrator/releases/tag/v0.2.0
