// 10 分钟极速上手交互式向导（支持交互式引导与非交互命令行参数）：
//   npm run init
//   npx tsx scripts/init.ts --demo
//   npx tsx scripts/init.ts --non-interactive --app-id cli_xxx --app-secret xxx --chat-id oc_xxx --demo --cli claude [--dry]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import * as lark from '@larksuiteoapi/node-sdk';
import { PLUGIN_DIR } from '../src/config.js';
import type { Cli } from '../src/engine/configuration.js';
import { cliVersion } from '../src/engine/identity.js';
import {
  applyInitEnv,
  deriveDefaultAliasAndPrefix,
  ensureProjectProfileForMode,
  provisionDemoWorkspace,
  selectDefaultCliInConfig,
  type InitMode,
} from '../src/initWizard.js';
import { readEnvVar, validateNewProject } from '../src/onboarding.js';
import { loadProjects } from '../src/projects.js';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const root = path.resolve(here, '..');
const envFile = path.join(root, '.env');
const envExampleFile = path.join(root, '.env.example');

const argv = process.argv.slice(2);
const hasFlag = (name: string): boolean => argv.includes(`--${name}`);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const dry = hasFlag('dry');
const nonInteractive = hasFlag('non-interactive');
const useDemoFlag = hasFlag('demo');
const skipDoctor = hasFlag('skip-doctor');

const maskSecret = (s: string): string => (s.length <= 8 ? '****' : `${s.slice(0, 4)}…${s.slice(-4)}`);

async function detectAvailableClis(): Promise<Array<{ cli: Cli; version: string | null }>> {
  const order: Cli[] = ['claude', 'codex', 'opencode'];
  const out: Array<{ cli: Cli; version: string | null }> = [];
  for (const cli of order) {
    try {
      const v = await cliVersion(cli);
      out.push({ cli, version: v });
    } catch {
      out.push({ cli, version: null });
    }
  }
  return out;
}

async function verifyFeishuAndListChats(
  appId: string,
  appSecret: string,
): Promise<{ ok: boolean; error?: string; chats: Array<{ chatId: string; name: string }> }> {
  try {
    const tokenResp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(8000),
    });
    const tokenBody = (await tokenResp.json().catch(() => null)) as { code?: number; msg?: string } | null;
    if (!tokenBody || tokenBody.code !== 0) {
      return { ok: false, error: tokenBody?.msg ?? `HTTP ${tokenResp.status}`, chats: [] };
    }
    const client = new lark.Client({ appId, appSecret });
    const listRes = await client.im.chat.list({ params: { page_size: 50 } });
    const chats = (listRes?.data?.items ?? [])
      .filter((c): c is { chat_id: string; name?: string } => Boolean(c.chat_id))
      .map((c) => ({ chatId: c.chat_id, name: c.name?.trim() || '(未命名群聊)' }));
    return { ok: true, chats };
  } catch (e) {
    return { ok: false, error: (e as Error).message, chats: [] };
  }
}

async function main(): Promise<void> {
  console.log('\n🚀 pipeline-orchestrator 快速初始化向导\n');

  const existingEnvText = fs.existsSync(envFile)
    ? fs.readFileSync(envFile, 'utf-8')
    : fs.existsSync(envExampleFile)
      ? fs.readFileSync(envExampleFile, 'utf-8')
      : '';

  const rl = nonInteractive ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (promptText: string, defaultVal?: string): Promise<string> => {
    if (!rl) return defaultVal ?? '';
    const suffix = defaultVal ? ` [默认: ${defaultVal}]` : '';
    const ans = (await rl.question(`${promptText}${suffix}：`)).trim();
    return ans || (defaultVal ?? '');
  };

  try {
    // 1. 检查配套 pipeline-plugin 目录
    let customPluginDir = flag('plugin-dir') ?? readEnvVar(existingEnvText, 'PIPELINE_PLUGIN_DIR') ?? undefined;
    const effectivePluginDir = customPluginDir ? path.resolve(root, customPluginDir) : PLUGIN_DIR;
    const pluginManifest = path.join(effectivePluginDir, '.claude-plugin', 'plugin.json');
    if (fs.existsSync(pluginManifest)) {
      console.log(`✅ 阶段技能插件已就绪：${effectivePluginDir}`);
    } else {
      console.log(`⚠️ 未检测到配套插件目录：${effectivePluginDir}`);
      const wantClone = nonInteractive
        ? hasFlag('clone-plugin')
        : /^(y|yes|1|)$/i.test(await ask('是否自动从 GitHub 克隆 pipeline-plugin 到平级目录？(Y/n)', 'Y'));
      if (wantClone && !dry) {
        console.log('   正在克隆 https://github.com/AndsGo/pipeline-plugin.git ...');
        execFileSync('git', ['clone', 'https://github.com/AndsGo/pipeline-plugin.git', effectivePluginDir], {
          stdio: 'inherit',
        });
        console.log(`✅ 已克隆至 ${effectivePluginDir}`);
      }
    }

    // 2. 自动探测本机已安装的 Agent CLI
    console.log('\n== 1/4 检测本机可用 Agent CLI ==');
    const detectedClis = await detectAvailableClis();
    for (const item of detectedClis) {
      console.log(`  ${item.version ? '✅' : '⚪'} ${item.cli.padEnd(9)} ${item.version ? `已安装 (${item.version})` : '未检测到'}`);
    }
    const firstReadyCli = detectedClis.find((x) => x.version)?.cli ?? 'claude';
    const cliFlag = flag('cli')?.toLowerCase() as Cli | undefined;
    let selectedCli: Cli = cliFlag ?? firstReadyCli;
    if (!cliFlag && rl) {
      const picked = (await ask('选择默认执行引擎 (claude / codex / opencode)', firstReadyCli)).toLowerCase();
      if (picked === 'claude' || picked === 'codex' || picked === 'opencode') selectedCli = picked;
    }

    // 3. 飞书应用凭证与自动列群点选
    console.log('\n== 2/4 配置飞书自建应用与目标群聊 ==');
    console.log('  💡 权限一键导入文件：examples/feishu-permissions.minimal.json（或 full.json）');
    console.log('  💡 事件订阅请选择「使用长连接接收事件」，添加 im.message.receive_v1 与回调 card.action.trigger\n');

    const prevAppId = readEnvVar(existingEnvText, 'FEISHU_APP_ID');
    const prevSecret = readEnvVar(existingEnvText, 'FEISHU_APP_SECRET');
    const prevChatId = readEnvVar(existingEnvText, 'FEISHU_CHAT_ID');

    const defaultAppId = prevAppId && prevAppId !== 'cli_xxx' ? prevAppId : undefined;
    const defaultSecret = prevSecret && prevSecret !== 'xxx' ? prevSecret : undefined;
    const defaultChatId = prevChatId && prevChatId !== 'oc_xxx' ? prevChatId : undefined;

    const appId = flag('app-id') ?? (await ask('飞书 FEISHU_APP_ID（cli_ 开头）', defaultAppId));
    let appSecret = flag('app-secret') ?? '';
    if (!appSecret) {
      if (rl) {
        const hint = defaultSecret ? ` [直接回车保留现有 ${maskSecret(defaultSecret)}]` : '';
        const entered = (await rl.question(`飞书 FEISHU_APP_SECRET${hint}：`)).trim();
        appSecret = entered || (defaultSecret ?? '');
      } else {
        appSecret = defaultSecret ?? '';
      }
    }
    if (!appId || !appSecret) {
      console.error('\n✗ FEISHU_APP_ID 与 FEISHU_APP_SECRET 不能为空。');
      process.exit(1);
    }

    let chatId = flag('chat-id') ?? '';
    if (!chatId) {
      console.log('  正在校验飞书凭证并拉取机器人所在群列表...');
      const check = await verifyFeishuAndListChats(appId, appSecret);
      if (!check.ok) {
        console.warn(`  ⚠ 飞书接口校验未通过（${check.error}）。你仍可先手动填入 oc_ 开头的群 chat_id。`);
        chatId = await ask('飞书群 FEISHU_CHAT_ID（oc_ 开头）', defaultChatId);
      } else if (check.chats.length > 0) {
        console.log(`  ✅ 飞书凭证有效！检测到机器人已加入 ${check.chats.length} 个群：`);
        check.chats.forEach((c, idx) => {
          console.log(`    [${idx + 1}] ${c.name} (${c.chatId})`);
        });
        if (rl) {
          const defaultChoice = defaultChatId
            ? String(Math.max(1, check.chats.findIndex((c) => c.chatId === defaultChatId) + 1))
            : '1';
          const ans = await ask('请输入群序号，或直接粘贴 oc_ 开头的 chat_id', defaultChoice);
          const idx = Number(ans);
          chatId = Number.isInteger(idx) && idx >= 1 && idx <= check.chats.length
            ? check.chats[idx - 1].chatId
            : ans;
        } else {
          chatId = defaultChatId ?? check.chats[0].chatId;
        }
      } else {
        console.warn('  ✅ 飞书凭证有效，但暂未查到机器人所在的群（请确认应用已发布、已开启 im:chat:readonly 权限并把机器人拉进群）。');
        chatId = await ask('飞书群 FEISHU_CHAT_ID（oc_ 开头）', defaultChatId);
      }
    }
    if (!chatId || !chatId.startsWith('oc_')) {
      console.error(`\n✗ FEISHU_CHAT_ID 必须以 oc_ 开头（当前值：${chatId || '空'}）。`);
      process.exit(1);
    }

    // 4. 选择使用模式与目标代码仓库（支持内置 demo 演练仓）
    console.log('\n== 3/4 选择使用场景与目标仓库 ==');
    console.log('  [1] 业务/代码问答与数据助手（推荐先体验 · 5 分钟零侵入：群内 @机器人 查代码/查库/出表/一键转需求）');
    console.log('  [2] 全流程研发工单流水线（/new 澄清 → 计划 → 实现 → 独立评审 → 验收 → 沉淀闭环）');
    const modeFlag = flag('mode');
    let mode: InitMode = modeFlag === 'pipeline' ? 'pipeline' : 'business';
    if (!modeFlag && rl) {
      const mAns = await ask('选择场景模式 (1 或 2)', '1');
      mode = mAns === '2' || mAns.toLowerCase() === 'pipeline' ? 'pipeline' : 'business';
    }

    let repoInput = flag('repo') ?? (useDemoFlag ? 'demo' : '');
    if (!repoInput && rl) {
      repoInput = await ask('本地目标 Git 仓库路径（直接输入 demo 可自动创建内置演练样板仓）', 'demo');
    }
    let repoPath: string;
    if (!repoInput || repoInput.toLowerCase() === 'demo') {
      const demoDir = path.join(root, 'data', 'demo-shop');
      repoPath = dry ? demoDir : provisionDemoWorkspace(demoDir);
      console.log(`  ✅ 已准备内置演练样板仓：${repoPath}`);
    } else {
      repoPath = path.resolve(repoInput);
    }

    if (!dry) {
      if (!fs.existsSync(repoPath)) {
        console.error(`\n✗ 仓库路径不存在：${repoPath}`);
        process.exit(1);
      }
      if (!fs.existsSync(path.join(repoPath, '.git'))) {
        console.error(`\n✗ ${repoPath} 不是 Git 仓库（缺少 .git 目录）。`);
        process.exit(1);
      }
    }

    let existingProjects: ReturnType<typeof loadProjects> = [];
    const curProjJson = readEnvVar(existingEnvText, 'PIPELINE_PROJECTS');
    if (curProjJson) {
      try {
        existingProjects = loadProjects({ PIPELINE_PROJECTS: curProjJson } as NodeJS.ProcessEnv)
          .filter((p) => fs.existsSync(p.repo));
      } catch {
        existingProjects = [];
      }
    }

    const derived = deriveDefaultAliasAndPrefix(
      repoPath,
      existingProjects.map((p) => p.alias),
      existingProjects.map((p) => p.prefix),
    );
    const alias = flag('alias') ?? (await ask('项目别名（群内指代名称）', derived.alias));
    const prefix = (flag('prefix') ?? (await ask('工单号前缀（1-6 位字母）', derived.prefix))).toUpperCase();

    const filteredExisting = existingProjects.filter((p) => p.alias.toLowerCase() !== alias.toLowerCase());
    const validationErrors = validateNewProject(filteredExisting, { alias, repo: repoPath, prefix });
    if (validationErrors.length) {
      console.error(`\n✗ 项目参数校验未通过：\n${validationErrors.map((e) => `  - ${e}`).join('\n')}`);
      process.exit(1);
    }

    // 5. 生成/更新配置并运行体检
    console.log('\n== 4/4 写入配置与环境体检 ==');
    const nextEnv = applyInitEnv(existingEnvText, {
      feishuAppId: appId,
      feishuAppSecret: appSecret,
      feishuChatId: chatId,
      alias,
      repo: repoPath,
      prefix,
      mode,
      bindChatToProject: true,
      pluginDir: customPluginDir,
    });
    const consoleToken = readEnvVar(nextEnv, 'CONSOLE_TOKEN') ?? '';

    if (dry) {
      console.log('\n[--dry 预览模式] 未落盘任何文件：');
      console.log(`  - 默认引擎: legacy-${selectedCli}`);
      console.log(`  - 目标项目: ${alias} (${prefix}-) -> ${repoPath} [mode=${mode}]`);
      console.log(`  - 绑定飞书群: ${chatId}`);
      return;
    }

    if (fs.existsSync(envFile)) {
      const backupDir = path.join(root, 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const backupPath = path.join(backupDir, `env-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`);
      fs.copyFileSync(envFile, backupPath);
      console.log(`  📦 已备份原 .env 至 ${path.relative(root, backupPath)}`);
    }
    fs.writeFileSync(envFile, nextEnv, 'utf-8');
    console.log('  ✅ 已更新 .env');

    const cliCfg = selectDefaultCliInConfig(selectedCli);
    console.log(`  ✅ 已设置默认执行引擎为 ${selectedCli} (${cliCfg.profileId})`);

    const profileRes = ensureProjectProfileForMode(repoPath, alias, mode);
    console.log(
      profileRes.created
        ? `  ✅ 已生成项目约定模板：${profileRes.filePath}（模式：${mode === 'business' ? '业务问答助手' : '研发流水线'}）`
        : `  ℹ️ 保留已有项目约定文件：${profileRes.filePath}`,
    );

    if (!skipDoctor) {
      console.log('\n🩺 正在执行零成本环境体检 (npm run doctor)...\n');
      spawnSync(process.execPath, ['--import', 'tsx', path.join(root, 'scripts', 'doctor.ts'), '--no-infer'], {
        cwd: root,
        stdio: 'inherit',
      });
    }

    const startDaemonCmd = process.platform === 'win32' ? '.\\scripts\\start-daemon.ps1' : './scripts/start-daemon.sh';
    const startWebCmd = process.platform === 'win32' ? '.\\scripts\\start-web.ps1' : './scripts/start-web.sh';
    const firstMsg = repoPath.endsWith('demo-shop')
      ? '@机器人 同步店铺额度   （或问：@机器人 为什么商品没有内部颜色属性会被拦截刊登？）'
      : mode === 'business'
        ? '@机器人 帮我梳理一下这个仓库的核心模块和主要入口'
        : `@机器人 /new 给 ${alias} 增加一个健康检查接口`;

    console.log('\n🎉 初始化完成！接下来只需 2 步即可体验：');
    console.log(`  1. 启动后台编排服务：  ${startDaemonCmd}`);
    console.log(`     启动 Web 控制台：   ${startWebCmd}   （打开 http://localhost:8377 ，登录口令见 .env 中 CONSOLE_TOKEN，长度 ${consoleToken.length} 位）`);
    console.log(`  2. 在飞书群里直接发送：${firstMsg}\n`);
  } finally {
    rl?.close();
  }
}

await main();
