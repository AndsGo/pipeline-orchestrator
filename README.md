# pipeline-orchestrator

[![CI](https://github.com/AndsGo/pipeline-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/AndsGo/pipeline-orchestrator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/AndsGo/pipeline-orchestrator)](https://github.com/AndsGo/pipeline-orchestrator/releases)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **English summary** — A self-hosted AI agent & software-delivery orchestrator with **Feishu (Lark)** as its primary collaborative interface. Use it out-of-the-box in **5 minutes** as a zero-intrusion **Business & Codebase Q&A Assistant** (natural-language diagnosis, scannable alert cards, auto-synced Feishu spreadsheets, zero-LLM scheduled shortcuts, `@requester` mentions, and 1-click escalation to product requirements or bug reports), or scale up to an auditable **8-stage autonomous R&D pipeline** (`clarify → plan → implement → independent review → CI → acceptance → release → knowledge compounding`) powered by **Claude Code, Codex CLI, or OpenCode**. Runs entirely on your intranet via outbound WebSocket — **no public IP, domain, or tunnel required**.

以 **飞书群** 为统一协作入口的自托管 AI Agent 与研发交付编排器（支持 **Claude Code / Codex / OpenCode** 多引擎，全出站长连接，**无需公网 IP、域名或内网穿透**）。

你可以按团队需要**渐进式启用三层能力**——既能 **5 分钟零侵入** 搭起面向非技术业务与运营团队的「查代码 / 查只读库 / 出在线表格」AI 诊断助手，也能随时升级为「需求池 → Bug 跟踪 → 八阶段自主研发工单」的完整工程流水线：

| 能力层级 | 适用人群 | 核心体验 |
| :--- | :--- | :--- |
| **L1 · 业务与代码诊断助手**<br/>（5 分钟开箱，零代码仓侵入） | 运营、产品、客服、研发 | 群内直接 `@机器人` 说话或引用报错截图提问 → **一眼扫读青/橙警示卡片**、首句加粗定论、**自动生成/写回飞书在线表格**、`shortcuts.json` **零模型秒回与工作日定时播报**、4 层抗噪上下文回看、结果自动 `@提问人` |
| **L2 · 需求池与故障协同闭环**<br/>（一键从问答升级，不锁话题） | 产品负责人、测试、技术负责人 | 诊断卡底部内置 **「📝 选择方案转需求 / 🐞 报系统故障」** 按钮 → 多方案单选拍板后自动另开专属话题梳理版本化产品需求卡（`/req`）或独立跟踪故障分诊与上线验证（`/bug`） |
| **L3 · 八阶段自主研发流水线**<br/>（可审计、强契约工程交付） | 研发团队 | `/new` 驱动 **澄清 → 计划 → 实现 → 独立评审 → CI → 验收 → 上线 → 知识沉淀**；198 行纯函数状态机路由、四态 JSON Schema 契约、Git 工件交接，人只在关键审批卡点做决策 |

理念与架构背景见：
- 理念：[搭建自己的 Agent Harness 环境](https://kakaclo.gitbook.io/kakclo-open-wiki/da-jian-zi-ji-de-agent-harness-huan-jing)
- 实现：[`docs/architecture.md`](docs/architecture.md)

---

## 交互卡片长什么样

在飞书群里 `@机器人` 询问业务异常或数据问题，机器人只读核查代码与数据后交付单张结构化互动卡片：

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 🟧 产品池未填销售属性致颜色取不到 · demo-shop                         │
├──────────────────────────────────────────────────────────────────────┤
│ @提问人 颜色取不到，是因为中台产品池没给子 SKU 填销售属性，刊登页只认  │
│ 内部属性。                                                           │
│ • 颜色藏在源属性「规格」文字括号内，尚未拆分为独立内部属性            │
│ • 两条现成路径：产品池补填后重开页面，或在刊登页手动勾选销售属性提交  │
│                                                                      │
│ 风险与限制                                                           │
│ • 直径属性在源数据中同样为空，需按实物一并补齐以免卡必填校验          │
│                                                                      │
│ 下一步                                                               │
│ • 打开产品池给子 SKU 补填内部颜色/直径，保存后刷新刊登页              │
│                                                                      │
│ [ 展开依据 ]  [ 📊 打开在线表格 ]  [ 📝 选择方案转需求(2) ] [ 🐞 报系统故障 ] │
└──────────────────────────────────────────────────────────────────────┘
```

- **简洁 / 专业双档原位切换**：默认展示业务语言短结论，研发点「展开依据」原位查看完整库表行号与代码推理，**不重跑模型**。
- **抗噪上下文感知**：支持引用同事原报错消息直接复用已查会话、群主线 15 分钟指代追问自动续接、子话题「分析下上面这个问题」4 层漏斗抗噪回看，以及 40 轮上限 1 轮无工具自动收尾抢救。

---

## 两种上手路径：30 秒免飞书本地试聊 vs 10 分钟接入飞书群

### 路径 A：30 秒免飞书本地试聊沙箱（零飞书账号、开箱即玩）

还没注册飞书自建应用？一行命令即可在浏览器里完整体验真实的确定性路由、0ms 快捷导表（含网页内联 CSV 预览）、Agent 代码+数据快照诊断、`展开依据 / 简洁显示` 与多方案点选转需求：

```bash
git clone https://github.com/AndsGo/pipeline-orchestrator.git
cd pipeline-orchestrator
npm install
npm run playground
```

终端会自动初始化内置演练样板仓 `demo-shop` 并打印控制台口令，浏览器打开 **http://localhost:8377/#/playground** 即可直接开聊！

---

### 路径 B：10 分钟接入真实飞书群（交互式向导）

#### 前置准备
1. **Node.js ≥ 20** 与 **Git**；
2. 本机已安装并登录任一 Agent CLI：**Claude Code**（`claude`）、**Codex CLI**（`codex`）或 **OpenCode**（`opencode`）；
3. **2 分钟建好飞书机器人**（详见 [`examples/README.md`](examples/README.md)）：
   - 在 [飞书开放平台](https://open.feishu.cn/app) 新建企业自建应用 → 添加 **机器人** 能力；
   - 进入 **权限管理 → 批量导入/导出权限**，粘贴 [`examples/feishu-permissions.minimal.json`](examples/feishu-permissions.minimal.json)（或含在线表格与看板的 [`full.json`](examples/feishu-permissions.full.json)）一键开通全部权限；
   - 进入 **事件与回调**，订阅方式选 **使用长连接接收事件/回调**，添加事件 `im.message.receive_v1` 与回调 `card.action.trigger`，发布应用并把机器人拉入测试群。

### 一键初始化与启动

```bash
git clone https://github.com/AndsGo/pipeline-orchestrator.git
cd pipeline-orchestrator
npm install
npm run init
```

`npm run init` 交互式向导会自动帮你完成：
1. 检测（或自动克隆）配套阶段技能库 [`pipeline-plugin`](https://github.com/AndsGo/pipeline-plugin)；
2. 探测本机已安装的 `claude / codex / opencode` CLI 并设为默认引擎；
3. 在线校验飞书 `App ID / App Secret` 并**自动列出机器人所在飞书群供序号点选**（免手查 `oc_xxx`）；
4. 选择「业务问答助手」或「研发流水线」模式——**手头暂无现成业务仓时，直接回车选 `demo` 即可自动生成内置演练样板仓**；
5. 自动生成 `.env`、Web 控制台口令与 `PIPELINE.md` 并执行 `npm run doctor` 体检。

体检通过后启动服务：

```bash
# Linux / macOS
./scripts/start-daemon.sh
./scripts/start-web.sh          # 可选：启动 http://localhost:8377 Web 控制台

# Windows PowerShell
.\scripts\start-daemon.ps1
.\scripts\start-web.ps1         # 可选：启动 http://localhost:8377 Web 控制台
```

> **Docker 容器一键常驻（Linux 服务器推荐）**：镜像已内置 `pipeline-plugin`、`claude` 与 `codex` CLI，`restart: unless-stopped` 自动守护进程，无需额外配置看门狗：
> ```bash
> docker compose up -d
> docker compose logs -f daemon
> ```

### 渐进式三步体验

1. **第 1 步（即刻体验群内 AI 诊断与秒回报表）**：在飞书群里 `@机器人` 发送：
   - 若使用内置 `demo` 样板仓：`@机器人 同步店铺额度`（体验 0 模型秒回报表）或 `@机器人 为什么商品没有内部颜色属性会被拦截刊登？`
   - 若接入你自己的仓库：`@机器人 帮我梳理一下这个项目的核心模块与主要入口`
2. **第 2 步（体验多方案转需求与快捷任务固化）**：
   - 点击诊断卡片下方的 **「📝 转产品需求」** 或 **「🐞 报系统故障」** 按钮，体验不锁死原问答话题的专属单据流转；
   - 参考 [`examples/business-assistant/`](examples/business-assistant/) 与 [`docs/shortcuts.md`](docs/shortcuts.md) 将高频查询固化成秒回脚本。
3. **第 3 步（体验八阶段自主研发工单）**：在群里发送 `@机器人 /new 给项目增加一个健康检查接口`，体验从澄清问答卡、PRD 预览确认、计划审批、子代理实现、独立评审到知识沉淀的完整交付旅程（完整指南见 [`docs/getting-started.md`](docs/getting-started.md)）。

---

## 系统架构全景

```mermaid
flowchart LR
  FS["飞书<br/>群聊 / 互动卡片 / 在线表 / 多维表格"]
  MODEL["模型与 Agent CLI<br/>Claude / Codex / OpenCode"]
  JK["Jenkins<br/>（可选 CI）"]
  GL["GitLab<br/>（可选 MR 评审与合并）"]
  subgraph HOST["执行机（内网自托管）"]
    D["编排 daemon<br/>确定性路由 · 状态机 · 快捷任务调度"]
    S["隔离执行会话<br/>只读快查护栏 / 工单 worktree"]
    W["Web 服务 (:8377)<br/>管理控制台 + 结果预览 + Webhook"]
  end
  D -- "出站 wss 长连接" --> FS
  FS -- "消息与卡片点击回传" --> D
  D -- "spawn" --> S
  S -- "HTTPS" --> MODEL
  D -- "触发 / 轮询" --> JK
  S -- "git / 合并 MR" --> GL
  GL -. "唯一可选入站" .-> W
```

除可选的 GitLab Webhook（`:8377`）外，所有网络连接均为**内网向外主动发起**。

---

## Web 管理控制台与试聊沙箱（`:8377`）

启动 `start-web`（或直接运行 `npm run playground`）后访问 **http://localhost:8377/**（使用 `.env` 中的 `CONSOLE_TOKEN` 登录）：
- **免飞书试聊沙箱（`#/playground`）**：无需配置飞书即可在网页内与内置 `demo-shop` 或本地任意业务仓对话，完整体验双色警示卡片、内联 CSV 导出预览、展开依据、多方案转需求及子话题/引用续聊；
- **运行总览与待办聚合**：实时查看在跑会话、并发水位、待人工拍板的审批卡与待排期需求；
- **配置热重载与多引擎管理**：可视化编辑项目配置、切换并验证 Claude / Codex / OpenCode 执行配置、设置全局/项目级「简洁 vs 专业」回复展示档位；
- **全量留痕查阅**：在线检索工单工件、需求池卡片、独立 Bug 状态流转与历史回复双视图记录。

---

## 核心工程设计（一分钟版）

| 设计 | 一句话 | 源码位置 |
|---|---|---|
| **零模型确定性业务路由** | 自然语言 `0ms` 直达 `/run` 诊断、话题续聊或固化快捷脚本，永不误建单锁死话题 | `src/daemon/businessRoute.ts`、`src/shortcuts.ts` |
| **四态契约与纯函数状态机** | 阶段返回受 JSON Schema 严格校验；全部工单流转决策收敛在 198 行无 IO 的 `route()` 中 | `src/machine.ts`、`src/schema.ts` |
| **工件交接，独立评审** | 研发阶段间通过 Git 工件文档传递上下文；独立评审会话物理隔离实现会话记录 | `src/ticketRunner.ts`、`src/run/` |
| **宽进严出与超轮次抢救** | 结构化输出容错归一化隔离内部交接字段；触达 40 轮工具上限自动发起 1 轮无工具总结抢救 | `src/output/presentation.ts`、`src/daemon/adhoc.ts` |
| **多引擎冻结契约** | 支持按全局、项目、入口选择 Claude / Codex / OpenCode，工单与续聊周期内严格冻结配置 | `src/engine/` |
| **高可测性** | 交互端口与引擎全部可注入，`64+` 个测试文件、`777+` 项单测与全流程集成测试保驾护航 | `src/__tests__/` |

---

## 文档导航

| 想做什么 | 看哪里 |
|---|---|
| **30 秒免飞书体验 / 10 分钟接入飞书群** | `npm run playground` · [docs/getting-started.md](docs/getting-started.md)、[examples/README.md](examples/README.md) |
| **固化 0 模型秒回报表与定时播报** | [docs/shortcuts.md](docs/shortcuts.md)、[examples/demo-shop/](examples/demo-shop/)、[examples/business-assistant/](examples/business-assistant/) |
| **扩展钉钉 / 企业微信 / Slack 等多 IM 适配器** | [docs/im-port-adapters.md](docs/im-port-adapters.md) |
| 团队成员日常使用指南 | [ONBOARDING.md](ONBOARDING.md) |
| 全部飞书群指令与运维脚本参考 | [docs/commands.md](docs/commands.md)、[scripts/README.md](scripts/README.md) |
| 环境变量与 `PIPELINE.md` 配置大全 | [docs/configuration.md](docs/configuration.md) |
| 多引擎（Claude / Codex / OpenCode）执行配置 | [docs/agent-execution.md](docs/agent-execution.md) |
| 独立 Bug 故障反馈与验证闭环 | [docs/bug-workflow.md](docs/bug-workflow.md) |
| 架构、契约、状态机与交接设计 | [docs/architecture.md](docs/architecture.md) |
| 部署、看门狗常驻、升级与备份 | [docs/operations.md](docs/operations.md) |
| 常见问题排查 | [docs/troubleshooting.md](docs/troubleshooting.md) |
| 参与贡献 / 安全策略 / 版本历史 | [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [CHANGELOG.md](CHANGELOG.md) |

## 相关仓库

- [**pipeline-plugin**](https://github.com/AndsGo/pipeline-plugin) — 配套阶段 Skill 与 JSON Schema 契约仓库（`npm run init` 可自动拉取至平级目录）。

## 许可

[MIT](LICENSE)
