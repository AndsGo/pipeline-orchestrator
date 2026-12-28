# 运维与工具脚本说明（`scripts/`）

顶层 `scripts/` 仅保留日常初始化、服务启停、环境体检与可选看板建表脚本；历史迁移与多引擎内部验收探针已归档至 [`scripts/internal/`](internal/)。

## 1. 快速上手与项目接入

| 命令 / 脚本 | 用途 |
| :--- | :--- |
| `npm run playground`（`scripts/playground.ts`） | **免飞书本地试聊沙箱**：无需配置飞书应用，自动准备控制台口令与内置 `demo-shop` 样板仓并启动 `http://localhost:8377/#/playground` |
| `npm run init`（`scripts/init.ts`） | **交互式初始化向导**：自动检测 CLI、拉取插件、校验飞书凭证并列群点选、生成 `.env` / `PIPELINE.md` 或内置 `demo-shop` 演练仓 |
| `npm run doctor`（`scripts/doctor.ts`） | **环境体检**：检查 Node / Git / Agent CLI / 飞书连通性 / 项目目录与 `.gitignore`（默认 `--no-infer` 零成本；去掉参数做一次真实推理探测） |
| `npm run add-project`（`scripts/add-project.ts`） | **接入新项目**：校验仓库路径与工单号前缀冲突，自动备份 `.env` 并增量写入 `PIPELINE_PROJECTS` |
| `npm run list-chats`（`scripts/list-chats.mjs`） | 列出当前飞书机器人所在的所有群聊名称及 `oc_` 开头的 `chat_id` |
| `npm run system-map`（`scripts/system-map.ts`） | 为目标项目生成或更新系统能力地图（辅助研发阶段快速定位模块） |
| `npm run suggest-shortcuts`（`scripts/suggest-shortcuts.ts`） | 离线扫描 `data/adhoc/` 留痕，聚类高频/高耗时重复业务查询并生成 `shortcuts.json` 候选草案（支持 `--days`、`--min-count`、`--project`、`--json`） |

## 2. 常驻服务启停与看门狗（Windows PowerShell / Linux & macOS Bash）

| Windows（`.ps1`） | Linux / macOS（`.sh`） | 用途 |
| :--- | :--- | :--- |
| `.\scripts\start-daemon.ps1` | `./scripts/start-daemon.sh` | 启动飞书长连接编排主进程（加 `-Stop` / `--stop` 发送平滑排空停止信号） |
| `.\scripts\start-web.ps1` | `./scripts/start-web.sh` | 启动 `:8377` Web 管理控制台 + 结果预览 + GitLab Webhook 服务 |
| `.\scripts\start-watchdog.ps1` | `./scripts/start-watchdog.sh` | 启动后台看门狗（自动拉起退出进程、僵死检测与 `data/` 每日自动备份） |
| `.\scripts\register-watchdog.ps1` | —（Linux 用 cron / systemd 或 Docker） | 在 Windows 计划任务中注册无黑框后台看门狗 |
| `.\scripts\start-ticket.ps1` | `./scripts/start-ticket.sh` | 从命令行单独拉起或恢复某张研发工单（搭配 `npm run pause` 暂停工单） |

## 3. 可选飞书多维表格与知识空间初始化

仅当你需要启用多维表格看板、知识库、术语表或需求池投影时按需运行一次：

- `npx tsx scripts/bitable-setup.ts`：一键创建工单与阶段节点多维表格看板；
- `npx tsx scripts/kb-setup.ts`：初始化项目知识库表与飞书知识空间归档节点；
- `npx tsx scripts/glossary-setup.ts`：初始化业务术语表；
- `npx tsx scripts/req-setup.ts`：初始化产品需求池多维表格；
- `npx tsx scripts/kb-refresh-audit.ts` / `npx tsx scripts/wiki-probe.ts`：知识条目新鲜度巡检与知识空间节点权限连通性测试。

## 4. 内部运行时与回归归档

- `scripts/sheet-writeback.ts`：由编排器在子进程中自动调用的飞书在线电子表格导入与写回 worker，无需人工手动执行。
- [`scripts/internal/`](internal/)：编排器自身研发迭代用的三引擎能力契约验收（`accept-*`）、沙箱诊断探针（`diagnose-*`、`*-probe.*`）与早期一次性数据迁移脚本，普通用户无需关注。
