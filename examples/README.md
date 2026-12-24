# 开箱配置模板与飞书一键导入清单

本目录提供首次接入 `pipeline-orchestrator` 时可直接复制使用的配置模板，省去逐项手工勾选与从零编写配置的时间。

## 1. 飞书自建应用权限一键批量导入（2 分钟配完）

1. 打开 [飞书开放平台](https://open.feishu.cn/app) → 创建**企业自建应用** → 在左侧「添加应用能力」中添加 **机器人**。
2. 进入左侧 **开发配置 → 权限管理** → 点击页面右上角 **批量导入/导出权限** → 粘贴以下任一文件的全部 JSON 内容并确认申请：
   - [`feishu-permissions.minimal.json`](feishu-permissions.minimal.json)：**5 分钟极速体验版**（群内 `@机器人` 问答、互动卡片、引用消息/图片解析、话题上下文回看、`npm run init` 自动列群点选）。
   - [`feishu-permissions.full.json`](feishu-permissions.full.json)：**企业完整版**（在极速版基础上，增加**飞书在线电子表格自动生成与写回**、**多维表格看板/知识库/需求池**、**云文档与知识空间交付归档**）。
3. 进入左侧 **开发配置 → 事件与回调**（⚠️ 最容易漏的一步）：
   - **事件配置**：订阅方式选择 **使用长连接接收事件**（无需公网 IP 或域名），点击添加事件 → 搜索并勾选 **`接收消息 v2.0`（`im.message.receive_v1`）**。
   - **回调配置**：订阅方式同样选择 **使用长连接接收回调**，点击添加回调 → 搜索并勾选 **`卡片回传交互`（`card.action.trigger`）**。
   > 注：保存长连接订阅时，若飞书后台提示「未建立有效长连接」，先在本地填好 `App ID / App Secret` 启动一次 `daemon`（或运行 `npm run init` 后启动），再点保存即可秒过。
4. 进入左侧 **版本管理与发布** → 创建版本并提交发布 → 将机器人拉入你的飞书测试群。

## 2. 完整跨境电商演练样板仓（`demo-shop/`）

手头暂时没有现成业务仓库，或想先看一个完整配好的项目长什么样？直接查看 [`demo-shop/`](demo-shop/)（运行 `npm run init` 在仓库路径处回车选 `demo` 即可一键在 `data/demo-shop` 初始化为独立 Git 仓库体验）：

- [`demo-shop/src/listingValidator.ts`](demo-shop/src/listingValidator.ts) 与 [`demo-shop/data/catalog-snapshot.json`](demo-shop/data/catalog-snapshot.json)：模拟商品刊登合规闸门、销售属性校验与店铺周期额度快照；
- [`demo-shop/docs/pipeline/shortcuts.json`](demo-shop/docs/pipeline/shortcuts.json)：同时包含 **`mode: "direct"` 零模型秒回导表**（`同步店铺额度`）与 **`mode: "interpret"` 1 秒取证 + 单轮解读**（`快查商品 ALX060816`）两种快捷任务范式。

## 3. 接入自有项目的极简配置模板（`business-assistant/`）

将 [`business-assistant/`](business-assistant/) 下的文件复制到你目标业务仓库的 `docs/pipeline/` 目录，即可开启零心智负担的群内业务 AI 助手：

- [`business-assistant/PIPELINE.md`](business-assistant/PIPELINE.md)：开启 `audience: business`（一眼扫读短标题、异常橙色警示头、首句加粗定论、多方案单选转产品需求按钮、结果自动 `@提问人`、20s 只读慢查询护栏）。
- [`business-assistant/shortcuts.json`](business-assistant/shortcuts.json) 与 [`shortcuts/daily-report.mjs`](business-assistant/shortcuts/daily-report.mjs)：将高频日常查询固化为 **0 模型成本、秒级响应 + 工作日定时播报 + 自动更新飞书在线表格** 的快捷任务示例（60 秒热加载，无需重启服务）。
