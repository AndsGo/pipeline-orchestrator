# 高频 `/run` 任务固化协议（Project Shortcuts）

当某类业务查询、报表同步或故障取证在 `data/adhoc/` 中高频重复出现且口径稳定时，可在**目标项目仓库**的 `docs/pipeline/shortcuts.json` 中将其声明为项目快捷任务（Shortcut）。

- **目标项目仓库**负责：触发规则、只读取数与业务指标计算；
- **编排器**负责：热发现（按 `mtime` 自动生效，无需重启）、前置跳过模型分类、工作日定时调度、飞书在线表读写、单张业务卡片交付、落盘留痕与话题续聊衔接。

---

## 1. 清单位置与格式（`<项目仓库>/docs/pipeline/shortcuts.json`）

```json
{
  "shortcuts": [
    {
      "id": "shop-quota-sync",
      "title": "店铺发品额度同步",
      "match": [
        "(?:全部店铺|所有店铺|全店|各店铺)[\\s\\S]{0,40}(?:剩余发品数|发品额度|周期剩余|剩余额度)",
        "(?:同步|汇总|抓取|拉取|导出|刷新|更新)[\\s\\S]{0,35}(?:本周期剩余发品数|剩余发品数|店铺发品额度)"
      ],
      "exclude": [
        "^(?![\\s\\S]*(?:同步|汇总|最新))[\\s\\S]*(?:改代码|修改代码|为什么代码|怎么计算|规则是什么|逻辑是什么)",
        "^(?![\\s\\S]*(?:全部店铺|所有店铺|全店|各店铺))[\\s\\S]*\\b(?:BG|FZ|HW|JJ|MZ|QP|ALJ)\\d{3,6}\\b"
      ],
      "command": ["D:/work/workspace/odoo/venv/Scripts/python.exe", "-I", "docs/pipeline/shortcuts/shop_quota_sync.py"],
      "useSheet": true,
      "sheetSeedPattern": "剩余发品数|店铺等级",
      "schedule": "09:30,14:30,17:00",
      "timeoutSec": 30
    }
  ]
}
```

---

## 2. 脚本输入环境变量（由编排器注入）

| 环境变量 | 含义 |
|---|---|
| `PIPELINE_PROJECT_ALIAS` | 项目别名（如 `odoo-product`） |
| `PIPELINE_PROJECT_REPO` | 项目仓库绝对路径 |
| `PIPELINE_SHORTCUT_ID` | 快捷任务 `id` |
| `PIPELINE_USER_TEXT` | 用户当轮原话（已剥离引用尾巴） |
| `PIPELINE_TRIGGER` | `chat`（群聊触发）或 `schedule`（定时触发） |
| `PIPELINE_SCHEDULE_LABEL` | 定时档位标签（如 `09:30`，仅定时触发时提供） |
| `PIPELINE_SHEET_DIR` | 已绑定飞书在线表最近 4 页导出的 CSV 目录；脚本可读取基线并写入新 `<页名>.csv` |
| `PIPELINE_HAS_BOUND_SHEET` | `1` 表示当前已有绑定的飞书在线表；`0` 表示尚未建表（首次导表可写到 `PIPELINE_OUTBOX_DIR`） |
| `PIPELINE_OUTBOX_DIR` | 附件出件箱目录（非在线表附件或首次导入表格写在此处） |

---

## 3. 脚本输出 JSON 协议（`stdout`）

### 模式 A：全确定性直出（`mode: "direct"`，零模型成本）

```json
{
  "mode": "direct",
  "title": "店铺发品额度同步 · odoo-product",
  "summary": "100～150 字以内的业务结论",
  "detail": "点击「展开依据」可见的完整明细与口径说明",
  "risks": ["最多 2 条关键业务风险，无则 []"],
  "actions": ["最多 2 条可执行下一步，无则 []"],
  "evidence": ["数据来源与采样时间"],
  "handoff": "供后续话题追问大模型接手时的内部锚点"
}
```

### 模式 B：脚本取证 + 单轮轻量解读（`mode: "interpret"`）

适用于按 SKU / 批次号排查异常：脚本 1 秒把相关表与报错日志拉齐，编排器调用一次无工具单轮模型直接生成业务卡片：

```json
{
  "mode": "interpret",
  "title": "刊登异常诊断 · odoo-product",
  "facts": "脚本查出的结构化商品属性、图片标签与任务报错日志",
  "instruction": "请按【原因】与【业务处理步骤】简洁回答",
  "handoff": "sku=ALJ010476"
}
```

---

## 4. 控制台运维热开关（无需改代码或重启）

- `PIPELINE_SHORTCUTS`：留空全部启用；填 `off` 全部停用退回通用大模型；填 `off:odoo-product/shop-quota-sync` 单独停用某项。
- `PIPELINE_SHORTCUTS_SCHEDULE`：留空按项目 `shortcuts.json` 的 `schedule` 执行；填 `off` 暂停全部定时播报；填 `odoo-product/shop-quota-sync=10:00,16:00` 热覆盖时点。
- `PIPELINE_SHORTCUTS_CHAT_MAP`：JSON 对象，用于覆盖某定时任务的投递群 `chat_id`。
