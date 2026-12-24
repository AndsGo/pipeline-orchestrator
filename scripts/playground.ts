/**
 * 零飞书免建群本地试聊沙箱一键启动入口（npm run playground）：
 * - 无需注册飞书开放平台自建应用，无需配置 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_CHAT_ID；
 * - 自动确保 CONSOLE_TOKEN（至少 8 位）、内置演练工作区 data/demo-shop 与本机已安装的 Agent CLI 就绪；
 * - 直接拉起 Web 控制台并打印 #/playground 试聊沙箱地址与登录口令。
 */
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotenv } from '../src/dotenv.js';
import { readConfiguration, type Cli } from '../src/engine/configuration.js';
import { provisionDemoWorkspace, selectDefaultCliInConfig } from '../src/initWizard.js';
import { readEnvVar, upsertEnvVar } from '../src/onboarding.js';
import { dataDir } from '../src/paths.js';
import { createWebServer, log, mountRoutes } from '../src/web/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const envPath = path.join(root, '.env');
const envExamplePath = path.join(root, '.env.example');

function detectInstalledClis(): Cli[] {
  const candidates: Cli[] = ['claude', 'codex', 'opencode'];
  const found: Cli[] = [];
  const checkCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const cli of candidates) {
    try {
      execSync(`${checkCmd} ${cli}`, { stdio: 'ignore' });
      found.push(cli);
    } catch {
      /* not installed */
    }
  }
  return found;
}

function ensureConsoleToken(): { token: string; persisted: boolean } {
  loadDotenv(envPath);
  const fromEnv = process.env.CONSOLE_TOKEN?.trim();
  if (fromEnv && fromEnv.length >= 8) {
    return { token: fromEnv, persisted: fs.existsSync(envPath) };
  }

  let baseText = '';
  if (fs.existsSync(envPath)) {
    baseText = fs.readFileSync(envPath, 'utf-8');
  } else if (fs.existsSync(envExamplePath)) {
    baseText = fs.readFileSync(envExamplePath, 'utf-8');
  }

  const fromFile = readEnvVar(baseText, 'CONSOLE_TOKEN')?.trim();
  const nextToken = fromFile && fromFile.length >= 8 ? fromFile : randomBytes(12).toString('hex');
  const nextText = upsertEnvVar(baseText, 'CONSOLE_TOKEN', nextToken);
  fs.writeFileSync(envPath, nextText, 'utf-8');
  process.env.CONSOLE_TOKEN = nextToken;
  return { token: nextToken, persisted: true };
}

async function main(): Promise<void> {
  const { token } = ensureConsoleToken();

  // 自动识别本机可用的 Agent CLI（首次尚未配置 agent-config.json 时自动设为默认）
  const installedClis = detectInstalledClis();
  const cfg = readConfiguration();
  let activeCliNote = cfg.global.default;
  if (cfg.revision === 0 && installedClis.length > 0) {
    const picked = selectDefaultCliInConfig(installedClis[0]);
    activeCliNote = `${picked.profileId}（已自动识别本机 ${installedClis[0]} CLI）`;
  } else if (installedClis.length === 0) {
    activeCliNote = '未检测到本机 claude/codex/opencode（仍可直接体验 0 模型秒回快捷任务与导表预览）';
  }

  // 预热内置 demo-shop 演练样板仓，开箱立即可聊可查表
  const demoDir = provisionDemoWorkspace(path.join(dataDir(), 'demo-shop'));

  const port = Number(process.env.GITLAB_WEBHOOK_PORT ?? 8377);
  const mounts = mountRoutes(process.env, log);
  const server = createWebServer(mounts);

  server.listen(port, () => {
    console.log('');
    console.log('==================================================================');
    console.log('  🚀 Pipeline Orchestrator · 本地免飞书试聊沙箱已启动');
    console.log('==================================================================');
    console.log(`  👉 浏览器打开： http://localhost:${port}/#/playground`);
    console.log(`  🔑 控制台口令： ${token}`);
    console.log(`  📦 演练样板仓： ${demoDir}`);
    console.log(`  🤖 执行引擎  ： ${activeCliNote}`);
    console.log('------------------------------------------------------------------');
    console.log('  提示：无需配置飞书即可体验快捷秒回导表、Agent 诊断、展开依据与多方案转需求。');
    console.log('  后续准备接入真实飞书群时，运行 npm run init 即可一键连通。');
    console.log('  按 Ctrl+C 停止本地沙箱服务。');
    console.log('==================================================================');
    console.log('');
  });
}

void main();
