# 多 IM 平台与自定义前端 Port 适配指南

`pipeline-orchestrator` 从架构设计之初就将**核心编排状态机 / 业务问答引擎**与**具体聊天渠道（飞书）**解耦在两层清晰的端口契约之后。

这意味着：如果你所在的团队使用 **钉钉（DingTalk）**、**企业微信（WeCom）**、**Slack**、**Discord** 或**企业内部自研 Web 门户**，无需改动状态机（`src/machine.ts`）、确定性路由（`src/daemon/businessRoute.ts`）、快捷脚本引擎（`src/shortcuts.ts`）或输出记录模型（`src/output/records.ts`），只需实现一个 `Port` 适配器即可复用整套 Agent 能力。

---

## 1. 架构解耦全景：双层端口契约

```mermaid
flowchart LR
  subgraph ADAPTERS["接入渠道层（Port 实现）"]
    FS["FeishuPort<br/>src/feishu/port.ts"]
    PG["PlaygroundPort<br/>src/console/playground.ts"]
    CLI["CliPort / AutoPort<br/>src/ports.ts"]
    CUSTOM["DingTalk / WeCom / Slack<br/>自定义适配器"]
  end

  subgraph CORE["渠道无关的核心编排层"]
    ROUTE["确定性路由 & 快捷任务<br/>businessRoute.ts · shortcuts.ts"]
    ADHOC["单次诊断 · 续聊 · 超轮次抢救<br/>adhoc.ts · followup.ts · threads.ts"]
    OUTPUT["双档持久化输出 & 转需求/故障<br/>output/records.ts · reqFlow.ts · bugFlow.ts"]
    MACHINE["八阶段研发工单状态机<br/>machine.ts · ticketRunner.ts"]
  end

  FS <--> ROUTE
  PG <--> ROUTE
  CUSTOM <--> ROUTE
  CLI <--> MACHINE
  FS <--> MACHINE
  ROUTE --> ADHOC --> OUTPUT
```

编排器内部按使用深度划分了两个端口接口：

| 接口名称 | 定义位置 | 适用场景 | 必需实现的方法 |
| :--- | :--- | :--- | :--- |
| **`InteractionPort`** | [`src/ports.ts`](../src/ports.ts) | 仅驱动**八阶段研发工单**（如命令行 `npm run orchestrate` 或 CI 无人值守） | `askQuestions`、`confirmGate`、`notify`、`close`（可选：`sendOutput`、`sendReport`、`broadcast`、`sendFiles`） |
| **`DaemonPort`** | [`src/daemon/context.ts`](../src/daemon/context.ts) | 驱动**群聊业务问答、0ms 快捷报表、互动卡片展开/转需求、需求池与 Bug 协同** | `notify`、`chooseOption`、`confirmCommand`、`confirmGate`、`sendResult`、`sendDashboard`、`sendStatus`、`pendingLabels`（推荐实现：`sendOutput`、`showOutput`、`refreshOutputCard`、`sendFiles`、`openThread`） |

---

## 2. 仓库内现成的四套参考实现

在动手写新平台适配器前，建议直接对照仓库内已有的 4 个由简到繁的实现：

1. **`CliPort`（[`src/ports.ts`](../src/ports.ts)，约 45 行）**：基于 `node:readline` 的最小终端交互实现，展示如何收集带推荐项的澄清问题与审批备注。
2. **`AutoPort`（[`src/ports.ts`](../src/ports.ts)，约 25 行）**：无人值守实现，自动采纳推荐项并诚实标记「无法验证」的人工验收项。
3. **`PlaygroundRuntime.port`（[`src/console/playground.ts`](../src/console/playground.ts)，约 220 行，⭐ 最推荐起步参照）**：
   - **完全不依赖飞书 SDK**，用不到 250 行代码完整实现了 `DaemonPort`；
   - 跑通了自然语言 `/run` 诊断、快捷任务导表（`sendFiles` CSV 捕获）、结构化结果卡简洁/专业双档原位切换（`sendOutput` + `showOutput`）、多方案点选转需求（`chooseOption` + `openThread`）与 `@提问人` 展示层渲染。
4. **`FeishuPort`（[`src/feishu/port.ts`](../src/feishu/port.ts)）**：生产级全量实现，包含出站 WebSocket 长连接、卡片点击幂等锁、群历史 4 层漏斗上下文回看与飞书电子表格子进程写回。

---

## 3. 核心数据与生命周期不变量（适配必读）

为了让核心逻辑在任何 IM 平台上表现一致，新适配器需遵守以下 5 条契约：

1. **显式 `@bot` 入站门禁**：
   - 群聊噪音极大，入站监听器必须在调用任何路由或模型前校验「本条消息确实 `@` 了机器人」（私聊或专属沙箱除外），绝不监听全群闲聊。
2. **`Origin { chatId, rootId }` 群与话题二元组**：
   - 群主线消息传 `{ chatId }`（`rootId` 为 `undefined`）；
   - 子话题（Thread）内的消息传 `{ chatId, rootId }`。编排器的 `threads.json` 会自动按 `rootId` 绑定独立的 `/run` 会话、`REQ-*` 需求或 `BUG-*` 故障，互不串台。
   - **若目标 IM 不支持原生子话题（如普通企微群）**：让 `openThread` 直接在群里发一条带 `[REQ-001]` 前缀的根消息并返回该消息 ID，用户后续「引用回复」该消息时把被引用消息 ID 映射为 `quotedMessageId`，`routeBusinessMessage` 的「按卡续聊（`runByCard`）」机制会自动精准接回对应会话！
3. **引用上下文统一拼接 `QUOTE_MARK`**：
   - 当用户在 IM 中「引用某条报错消息」提问时，适配器只需将用户原话与被引用文本按 `${userText}\n\n【用户引用的消息】\n${quotedText}`（常量 `QUOTE_MARK` 见 `src/followup.ts`）拼好传入路由，下游去重、标题净化与会话绑定即可开箱生效。
4. **`OutputRecord` 持久层纯净与展示层 `@requester` 隔离**：
   - `sendOutput(draft, to, resolution)` 内部统一调用 `createOutputRecord` 落盘，再用 `bindOutputMessage(record.id, platformMessageId)` 绑定平台消息 ID；
   - **`draft.requesterId` 只存平台用户 ID（如 `ou_xxx`、`U0123ABC`、`staff_123`），落盘的 `summary / detail` 正文绝不混入平台专属标签**；在各平台自己的卡片渲染函数里再把 `requesterId` 转为 `<at id=...>`（飞书）、`<@U...>`（Slack）或 `@userid`（钉钉/企微）。
5. **保留自由文本答卡通路**：
   - 并不是所有客户端或群形态都能正常渲染/点击互动卡片按钮。像 `PlaygroundRuntime` 和 `FeishuPort` 一样，当存在未决的 `chooseOption` / `confirmGate` 时，若用户在群里 `@bot` 直接打字回复选项名或 `通过 / 驳回 原因`，优先匹配并 resolve 挂起的 Promise。

---

## 4. 三大主流 IM 免公网适配蓝图

以下三个平台均支持与飞书相同的**纯内网出站长连接（无需公网 IP、域名或反向代理）**：

### 4.1 钉钉（DingTalk Stream Mode）

- **官方 SDK**：`dingtalk-stream`（出站 WebSocket Stream 模式，免公网网关）
- **连接与入站映射**：
  - 注册机器人消息回调 `TOPIC_ROBOT`：
    - `chatId` ← `event.conversationId`
    - `sender / requester` ← `event.senderStaffId`（或 `senderId`）
    - `text` ← `event.text.content.trim()`（钉钉群机器人仅在被 `@` 时推送，天然满足 `@bot` 门禁）
- **卡片与原位更新**：
  - 使用钉钉 **AI 互动卡片 / 吊顶与群聊互动卡片 API**（注册卡片动作回调 Topic `TOPIC_CARD`）；
  - `sendOutput` 发送卡片后，记录 `outTrackId` 作为 `messageId`（调用 `bindOutputMessage(record.id, outTrackId)`）；
  - 用户点击「展开依据 / 简洁显示」时，收到 `TOPIC_CARD` 回调 `{ kind: 'output', key, level }`，读取 `readOutputRecord(key)` 并通过钉钉卡片更新接口按 `outTrackId` 原位刷新 Markdown，**0 模型调用**；
  - `@提问人` 渲染：钉钉互动卡片 Markdown 支持 `@staffId` 语法（结合 `atOpenIds` / `atUsers` 字段高亮提醒提问人）。

### 4.2 Slack（Socket Mode）

- **官方 SDK**：`@slack/bolt`（开启 `socketMode: true`，使用 `SLACK_APP_TOKEN` + `SLACK_BOT_TOKEN` 出站连接）
- **天然同构的话题映射**：
  - 监听 `app_mention` 事件：
    - `chatId` ← `event.channel`
    - `rootId` ← `event.thread_ts`（若在主频道发言则为 `undefined`；`openThread` 只需调用 `client.chat.postMessage({ channel, text })` 并返回 `res.ts`，后续回复带 `thread_ts: res.ts` 即进入原生 Slack Thread！）
    - `requester` ← `event.user`（如 `U06ABCDEF`）
- **Block Kit 卡片与表格导出**：
  - 将 `OutputRecord` 渲染为 Slack Block Kit：
    - `header` block（橙色警示可前置 `🟧`、常规前置 `🟩`）
    - `section` block（mrkdwn 正文，前置 `<@${record.requesterId}> ` 即可原生高亮 `@提问人`）
    - `actions` block（放置 `展开依据`、`📝 选择方案转需求`、`🐞 报系统故障` 按钮，`value` 序列化 `{ kind, key, level/target }`）
  - 监听 `app.action(/^pipeline_/)`：收到点击后调用 `client.chat.update({ channel, ts: body.message.ts, blocks })` 实现原位秒切；
  - `sendFiles`：直接调用 `client.files.uploadV2({ channel_id, thread_ts, file, filename })` 上传快捷脚本产出的 CSV / XLSX 报表。

### 4.3 企业微信（WeCom 智能机器人长连接 / 自建应用）

- **接入方式**：
  - **方式 A（纯出站免公网）**：企业微信智能机器人长连接模式 / 内网轻量云端事件转发队列；
  - **方式 B（内网网关回调）**：企业微信自建应用接收消息回调（挂载到现有 `src/web/server.ts` 新增 `/wecom` 路由）。
- **话题与卡片适配要点**：
  - 企业微信标准群聊无独立子话题树，但支持**引用回复**：
    - `openThread` 发送根消息并返回 `msgid`；
    - 用户引用任意结果卡或报错消息提问时，将企微消息体中的 `quote` 内容拼入 `QUOTE_MARK`，并将被引用的机器人卡片 `msgid` 传入 `quotedMessageId`，即可通过 `runByCard(quotedMessageId)` 自动续接对应会话；
  - **模板卡片交互**：自建应用可使用 `button_interaction` / `multiple_interaction` 模板卡片承载 `chooseOption` 与 `confirmGate`，点击后调 `response_code` 更新卡片状态；
  - `@提问人` 渲染：自建应用 Markdown 支持 `<@userid>` 直接提醒对应企微成员。

---

## 5. 最小自定义适配器骨架代码

新建 `src/myim/port.ts` 时，只需组合编排器现成的路由与执行原语（可完整参考 [`src/console/playground.ts`](../src/console/playground.ts)）：

```ts
import { routeBusinessMessage, handleOutputEscalation } from '../daemon/businessRoute.js';
import { execAdhoc, runFollowup, draftRequirementFromChat } from '../daemon/adhoc.js';
import { dispatch } from '../daemon/handlers/index.js';
import type { DaemonContext, DaemonPort } from '../daemon/context.js';
import { bindOutputMessage, createOutputRecord, readOutputRecord, renderOutput } from '../output/records.js';
import { resolveOutput } from '../output/configuration.js';
import { Semaphore } from '../semaphore.js';

// 1. 实现 DaemonPort（消息发送、结果卡落盘绑定、待答 Promise 表）
const port: DaemonPort = {
  async notify(tag, message, to) { /* 调用目标 IM 发送普通提示 */ },
  async sendResult(title, body, footer, to) { /* 发送通用卡片并返回平台 messageId */ return 'msg_1'; },
  async sendOutput(draft, to, resolution) {
    const rec = createOutputRecord(draft, { chatId: 'chat_1', rootId: undefined }, resolution ?? resolveOutput(draft.repo, draft.stage));
    const text = renderOutput(rec, rec.level);
    const platformMsgId = await sendPlatformCard(rec.title, text, rec); // 渲染按钮与 @requester
    bindOutputMessage(rec.id, platformMsgId);
    return platformMsgId;
  },
  async showOutput(id, level, to) {
    const rec = readOutputRecord(id);
    if (!rec?.messageId) return false;
    await updatePlatformCard(rec.messageId, renderOutput(rec, level), level);
    return true;
  },
  async chooseOption(tag, question, options, to) { /* 发单选卡并返回 Promise<string> */ return options[0]; },
  async confirmCommand(tag, what, to) { return true; },
  async confirmGate(ticket, gate, summary, concerns, detail) { return { approved: true }; },
  async sendDashboard(cfg, rt, tickets, to) {},
  async sendStatus(ticket, cursor, extra, timeline, to) {},
  pendingLabels: () => ({}),
};

// 2. 组装 DaemonContext，直接复用 routeBusinessMessage + dispatch + handleOutputEscalation
```

写完适配器后，参考 [`src/__tests__/playground.test.ts`](../src/__tests__/playground.test.ts) 注入临时 `PIPELINE_DATA_DIR` 编写契约测试，无需连接真实外部 IM 服务器即可验证秒回报表、展开依据与多方案转需求全链路。
