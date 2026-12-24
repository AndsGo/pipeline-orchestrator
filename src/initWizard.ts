import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readConfiguration, writeConfiguration, type Cli } from './engine/configuration.js';
import { projectsJsonWith, readEnvVar, upsertEnvVar } from './onboarding.js';
import { PROFILE_FILE, profileTemplate } from './profile.js';

export type InitMode = 'business' | 'pipeline';

export interface InitEnvInput {
  feishuAppId: string;
  feishuAppSecret: string;
  feishuChatId: string;
  alias: string;
  repo: string;
  prefix: string;
  mode: InitMode;
  bindChatToProject?: boolean;
  pluginDir?: string;
  consoleToken?: string;
}

/** 根据本地仓库目录名自动推导合法的项目别名与 1~6 位工单前缀（避开已占用的别名与前缀） */
export function deriveDefaultAliasAndPrefix(
  repoPath: string,
  existingAliases: string[] = [],
  existingPrefixes: string[] = [],
): { alias: string; prefix: string } {
  const base = path.basename(path.resolve(repoPath));
  let cleanAlias = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+/g, '-')
    .replace(/-$/, '');
  if (!cleanAlias) cleanAlias = 'app';
  const aliasSet = new Set(existingAliases.map((a) => a.toLowerCase()));
  let alias = cleanAlias;
  let seq = 2;
  while (aliasSet.has(alias.toLowerCase())) {
    alias = `${cleanAlias}-${seq++}`;
  }

  const parts = alias.split('-').filter((p) => /^[a-z]/i.test(p));
  let basePrefix = parts.length >= 2
    ? parts.map((p) => p[0]).join('').slice(0, 4).toUpperCase()
    : alias.replace(/[^a-z]/gi, '').slice(0, 2).toUpperCase();
  if (!/^[A-Z]{1,6}$/.test(basePrefix)) basePrefix = 'APP';

  const prefixSet = new Set(existingPrefixes.map((p) => p.toUpperCase()));
  let prefix = basePrefix;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const ch of alphabet) {
    if (!prefixSet.has(prefix)) break;
    prefix = `${basePrefix.slice(0, 5)}${ch}`;
  }
  return { alias, prefix };
}

/** 面向「5 分钟零侵入业务/代码问答助手」模式的 PIPELINE.md 模板 */
export function businessAssistantProfileTemplate(alias: string): string {
  return `---
# 场景模式：业务/代码问答与诊断助手（audience: business）
# 特性：飞书群内 @机器人 直接提问查代码/查只读库/出在线表；提供「📝 转产品需求 / 🐞 报系统故障」一键升级按钮与自动 @提问人。
audience: business
testEnv: none
acceptor: ops
release: none
---
# ${alias} 业务问答与流水线约定

## 全阶段

- 默认在群内提供只读问答、报错根因定位与数据报表导出，不在普通聊天中直接修改生产数据或推送分支。
- 可在此补充本项目的核心业务术语、常见模块目录说明或只读测试库连接提示（注意：密钥请放环境变量或本地受控配置，切勿提交明文密码到 Git）。
- 若需开通「0 模型秒回 + 工作日定时播报」的高频报表快捷任务，可参考编排器仓库 \`examples/business-assistant/shortcuts.json\` 在本目录下创建 \`shortcuts.json\`。
`;
}

/** 按所选模式确保目标仓库存在 docs/pipeline/PIPELINE.md（已有文件时原样保留绝不覆盖） */
export function ensureProjectProfileForMode(
  repo: string,
  alias: string,
  mode: InitMode,
): { created: boolean; filePath: string } {
  const filePath = path.join(repo, PROFILE_FILE);
  if (fs.existsSync(filePath)) return { created: false, filePath };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = mode === 'business' ? businessAssistantProfileTemplate(alias) : profileTemplate(alias);
  fs.writeFileSync(filePath, content, 'utf-8');
  return { created: true, filePath };
}

/** 生成/合并 .env 文本：保留模板注释与用户已有自定义项，仅精确更新初始化核心键 */
export function applyInitEnv(baseEnvText: string, input: InitEnvInput): string {
  let out = baseEnvText;
  out = upsertEnvVar(out, 'FEISHU_APP_ID', input.feishuAppId.trim());
  out = upsertEnvVar(out, 'FEISHU_APP_SECRET', input.feishuAppSecret.trim());
  out = upsertEnvVar(out, 'FEISHU_CHAT_ID', input.feishuChatId.trim());

  const currentProjectsRaw = readEnvVar(out, 'PIPELINE_PROJECTS');
  let baseProjectsJson = '{}';
  if (currentProjectsRaw) {
    try {
      const parsed = JSON.parse(currentProjectsRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        // 清理未修改的示例占位项目（如 myapp / lakeghost 示例路径不存在时）
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, { repo?: string }>)) {
          if (k === input.alias || (v?.repo && fs.existsSync(v.repo))) cleaned[k] = v;
        }
        baseProjectsJson = JSON.stringify(cleaned);
      }
    } catch {
      baseProjectsJson = '{}';
    }
  }

  let mergedProjectsJson = projectsJsonWith(baseProjectsJson, {
    alias: input.alias.trim(),
    repo: input.repo.trim(),
    prefix: input.prefix.trim().toUpperCase(),
  });
  if (input.bindChatToProject) {
    const map = JSON.parse(mergedProjectsJson) as Record<string, Record<string, unknown>>;
    if (map[input.alias.trim()]) {
      map[input.alias.trim()].chatId = input.feishuChatId.trim();
      mergedProjectsJson = JSON.stringify(map);
    }
  }

  out = upsertEnvVar(out, 'PIPELINE_PROJECTS', mergedProjectsJson);
  out = upsertEnvVar(out, 'PIPELINE_DEFAULT_REPO', input.alias.trim());
  out = upsertEnvVar(out, 'PIPELINE_DEFAULT_ROUTE', 'run');

  if (input.pluginDir?.trim()) {
    out = upsertEnvVar(out, 'PIPELINE_PLUGIN_DIR', input.pluginDir.trim().replace(/\\/g, '/'));
  }

  const existingConsoleToken = readEnvVar(out, 'CONSOLE_TOKEN');
  const nextToken = existingConsoleToken || input.consoleToken || randomBytes(12).toString('hex');
  out = upsertEnvVar(out, 'CONSOLE_TOKEN', nextToken);

  return out;
}

/** 将用户本机可用并选定的 CLI 写入执行配置全局默认项，开箱免去手工配 agent-config.json */
export function selectDefaultCliInConfig(selectedCli: Cli): { profileId: string; revision: number } {
  const current = readConfiguration();
  const targetId = `legacy-${selectedCli}`;
  if (current.revision > 0 && current.global.default === targetId) {
    return { profileId: targetId, revision: current.revision };
  }
  const updated = writeConfiguration(
    {
      ...current,
      global: { ...current.global, default: targetId },
    },
    current.revision,
  );
  return { profileId: targetId, revision: updated.revision };
}

/**
 * 为手头暂无现成代码仓的新用户一键生成内置演练样板仓（直接从 examples/demo-shop 模板复制并执行 Git 初始化）。
 */
export function provisionDemoWorkspace(targetDir: string): string {
  const abs = path.resolve(targetDir);
  const templateDir = path.resolve(import.meta.dirname, '..', 'examples', 'demo-shop');
  fs.mkdirSync(abs, { recursive: true });

  const copyMissingRecursive = (srcDir: string, dstDir: string): void => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        copyMissingRecursive(srcPath, dstPath);
      } else if (!fs.existsSync(dstPath)) {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  };

  copyMissingRecursive(templateDir, abs);

  if (!fs.existsSync(path.join(abs, '.git'))) {
    execSync('git init -q', { cwd: abs, stdio: 'ignore' });
    execSync('git config user.email "demo@local" && git config user.name "Demo Init"', { cwd: abs, stdio: 'ignore' });
    execSync('git add . && git commit -q -m "chore: init demo-shop sample repo"', { cwd: abs, stdio: 'ignore' });
  }
  return abs;
}
