# 10 分钟快速上手指南

本指南带你用最短路径在自己的环境里跑通 `pipeline-orchestrator`：
- **零飞书极速尝鲜（约 30 秒）**：暂时不想建飞书应用？运行 `npm run playground`，浏览器打开 `http://localhost:8377/#/playground` 即可直接对着内置 `demo-shop` 样板仓体验秒回导表、Agent 诊断与一键转需求；
- **前半程（约 5～10 分钟）**：用交互式向导 `npm run init` 搭起飞书群 AI 业务/代码诊断助手，跑通第一次问答卡片、秒回报表与一键转需求；
- **后半程（进阶，按需开启）**：用 `/new` 跑通一张从澄清、计划、实现、独立评审到验收沉淀的完整自主研发工单。

---

## 0. 环境前置

| 项 | 说明 |
|---|---|
| 操作系统 | Windows / Linux / macOS 均可（启动与看门狗脚本同时提供 `.ps1` 与 `.sh`） |
| Node.js ≥ 20 与 Git | 运行 `node -v` 与 `git --version` 确认 |
| 任一 Agent CLI | 本机已安装并完成登录：**`claude`**（Claude Code）、**`codex`**（Codex CLI）或 **`opencode`**（向导会自动探测并设为默认引擎） |
| 飞书企业自建应用 | 无需公网 IP 或域名（采用飞书官方长连接模式），按第 1 节 2 分钟建好 |

---

## 1. 创建飞书应用并一键导入权限（约 2 分钟）

1. 打开 [飞书开放平台](https://open.feishu.cn/app) → 点击 **创建企业自建应用** → 在左侧「添加应用能力」中添加 **机器人**。
2. **一键批量导入权限**（免逐个搜索勾选）：
   - 进入左侧 **开发配置 → 权限管理** → 点击右上角 **批量导入/导出权限**；
   - 复制本仓库 [`examples/feishu-permissions.minimal.json`](../examples/feishu-permissions.minimal.json) 的内容粘贴导入（若希望同步体验**自动生成飞书在线表格**、多维表格看板与云文档归档，可直接粘贴 [`examples/feishu-permissions.full.json`](../examples/feishu-permissions.full.json)）→ 点击确认申请权限。
3. **开启长连接事件与卡片回调**：
   - 进入左侧 **开发配置 → 事件与回调**；
   - **事件配置**：订阅方式选择 **使用长连接接收事件**，添加事件 **`接收消息 v2.0`（`im.message.receive_v1`）**；
   - **回调配置**：订阅方式选择 **使用长连接接收回调**，添加回调 **`卡片回传交互`（`card.action.trigger`）**。
   > 💡 **常见提示**：若飞书后台点保存时提示「应用尚未建立有效长连接」，属于正常现象——先跳到第 2 节填好凭证把本地 `daemon` 启动起来，再回飞书后台点一次保存即可通过！
4. 进入左侧 **版本管理与发布** → 创建版本并发布 → 新建一个飞书测试群并将机器人拉进群里；在「凭证与基础信息」页复制 **App ID** 与 **App Secret**。

---

## 2. 运行交互式初始化向导（`npm run init`）

```bash
git clone https://github.com/AndsGo/pipeline-orchestrator.git
cd pipeline-orchestrator
npm install
npm run init
```

按终端提示依次回车即可，向导会自动完成以下工作：
1. **自动准备 `pipeline-plugin`**：若平级目录尚未克隆 `pipeline-plugin`，输入回车即可自动拉取；
2. **自动探测 Agent CLI**：扫描本机已安装的 `claude / codex / opencode` 并写入默认执行配置（无需手配 `agent-config.json`）；
3. **校验飞书凭证并自动列群**：验证 `App ID / App Secret`，直接列出机器人所在的飞书群，输入序号 `1` 即可绑定 `FEISHU_CHAT_ID`；
4. **选择模式与目标仓库**：
   - **模式 `1`（推荐新手先选）**：**业务/代码问答与数据助手**（`audience: business` 只读安全模式）；
   - **模式 `2`**：**全流程研发工单流水线**；
   - 若你手头暂时没有本地业务 Git 仓库，在仓库路径提示处直接回车选择 **`demo`**，向导会自动在 `data/demo-shop` 生成一个带模拟刊登代码与快捷报表脚本的演练仓库；
5. **自动生成 `.env`、Web 控制台口令与 `docs/pipeline/PIPELINE.md`**，并在结尾自动执行零成本体检（`npm run doctor`）。

看到体检项无 `❌` 报错即可进入下一步（`⚠️` 为多维表格、GitLab、Jenkins 等可选扩展提示，不影响核心功能运行）。

---

## 3. 启动服务与第一次飞书对话（First Wow）

启动后台常驻 daemon 与可选的 Web 管理控制台：

```bash
# Linux / macOS
./scripts/start-daemon.sh
./scripts/start-web.sh

# Windows PowerShell
.\scripts\start-daemon.ps1
.\scripts\start-web.ps1
```

查看 `logs/daemon.log` 末尾出现以下两行即表示长连接就绪：

```text
[daemon] … daemon 就绪：并发上限 2，项目 …
[info]: [ '[ws]', 'ws client ready' ]
```

> 此时如果刚才第 1 节飞书后台的「事件与回调 → 长连接」还未保存，回飞书网页点保存并重新发布一次版本即可。

现在回到飞书测试群，`@机器人` 试试这三件事：

1. **体验代码与业务问题诊断**：
   - 若使用内置 `demo` 样板仓：发送 `@机器人 为什么商品没有内部颜色属性会被拦截刊登？`
   - 若接入你自己的代码仓：发送 `@机器人 帮我梳理一下这个仓库的核心模块和主要入口`
   - 几秒到几十秒后，机器人会发回一张顶部自动 `@你` 的结构化诊断卡片；点击 **「展开依据」** 可原位切换查看完整代码行号与推理细节。
2. **体验 0 模型秒回快捷报表**（内置 `demo` 样板仓已预置）：
   - 发送 `@机器人 同步店铺额度`，无需大模型推理即可秒级返回店铺额度汇总卡（若导入了 `full.json` 权限还会自动附上 **「📊 打开在线表格」** 按钮）。
   - 为你自己的项目添加快捷报表详见 [`shortcuts.md`](shortcuts.md) 与 [`examples/business-assistant/`](../examples/business-assistant/)。
3. **体验一键升级为产品需求或系统故障**：
   - 点击诊断卡片底部的 **「📝 转产品需求」**（若存在多种可行改法会先弹出单选拍板卡）或 **「🐞 报系统故障」**，机器人会自动另开一条专属子话题跟进需求梳理或故障分诊，原问答对话不受干扰。
4. **打开 Web 控制台**：
   - 浏览器打开 **http://localhost:8377/**，输入 `.env` 中自动生成的 `CONSOLE_TOKEN`，即可在网页端查看运行态、回复双视图记录与热更新配置。

---

## 4. 进阶：跑通第一张 `/new` 全流程研发工单

当你熟悉了问答诊断与需求池，想让 Agent 自动在独立 Git Worktree 里完成一张真实研发工单时：

1. 确认目标仓库的 `.gitignore` **没有**屏蔽 `docs/pipeline/`（`npm run doctor` 会自动提示；工单阶段交接文档需要入 Git 分支）。
2. 按项目实际调整目标仓库 `docs/pipeline/PIPELINE.md`（例如补充跑单测的命令模板、哪些目录禁止改动，开关说明见 [`configuration.md`](configuration.md)）。
3. 在飞书群里 `@机器人` 发送：

```text
/new 给用户列表接口加一个按创建时间排序的参数
```

一张中等需求工单（约 30～60 分钟）会自动走完以下闭环，**你只需要在卡片弹出时点选拍板**：
1. **分诊与澄清**：先读代码再提 1～3 个带推荐选项的业务确认题（可点按钮或打字回答 `全部通过`）→ 生成 **PRD 确认卡**；
2. **计划审批**：输出任务拆分与全局约束 → 弹出 **计划审批卡**；
3. **实现与独立评审**：在隔离 worktree 中按 TDD 分层实现，随后开启全新的**独立评审会话**（物理隔离实现过程，亲自跑测试核验 Spec 与代码质量；若 `BLOCK` 自动打回修复，上限 2 轮）；
4. **验收与知识沉淀**：自动执行可自动化验收项，人工项弹卡确认 → 归档交付总结并提炼可复用的项目知识与术语卡。

工单跑完后，目标仓库 `docs/pipeline/<工单号>/` 下会完整留存 `00-intake.md`、`10-prd.md`、`20-plan.md`、`30-review-r1.md`、`40-acceptance.md` 与 `95-delivery.md` 全部可审计工程工件。

---

## 5. 后续常用操作

- **接入第二个项目**：运行 `npm run add-project`（或在飞书群发 `/addproject`）；
- **配置开机/后台常驻看门狗**：见 [`operations.md`](operations.md)；
- **接入多维表格看板、GitLab MR 自动评审或 Jenkins CI**：取消 `.env` 对应小节注释后运行 `npm run doctor` 校验即可。
