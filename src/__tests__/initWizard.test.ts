import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readConfiguration } from '../engine/configuration.js';
import {
  applyInitEnv,
  deriveDefaultAliasAndPrefix,
  ensureProjectProfileForMode,
  provisionDemoWorkspace,
  selectDefaultCliInConfig,
} from '../initWizard.js';
import { readEnvVar } from '../onboarding.js';
import { readProfile } from '../profile.js';
import { parseShortcutOutput, parseShortcutsManifest } from '../shortcuts.js';

describe('Onboarding P0: initWizard, Feishu permission manifests, and demo starter kit', () => {
  let tmpRoot: string;
  const prevAgentCfg = process.env.PIPELINE_AGENT_CONFIG_FILE;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
    process.env.PIPELINE_AGENT_CONFIG_FILE = path.join(tmpRoot, 'agent-config.json');
  });

  afterEach(() => {
    if (prevAgentCfg === undefined) delete process.env.PIPELINE_AGENT_CONFIG_FILE;
    else process.env.PIPELINE_AGENT_CONFIG_FILE = prevAgentCfg;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('derives clean non-clashing alias and 1-6 letter prefix from arbitrary repo folder names', () => {
    expect(deriveDefaultAliasAndPrefix('D:/work/my-shop-backend')).toEqual({
      alias: 'my-shop-backend',
      prefix: 'MSB',
    });
    expect(deriveDefaultAliasAndPrefix('/opt/repos/123_order.service', ['order-service'], ['OS'])).toEqual({
      alias: 'order-service-2',
      prefix: 'OSA',
    });
  });

  it('generates clean .env from .env.example without leaving broken placeholder projects or overwriting custom console tokens', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const envExample = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf-8');
    const demoDir = provisionDemoWorkspace(path.join(tmpRoot, 'demo-shop'));

    const generated = applyInitEnv(envExample, {
      feishuAppId: 'cli_a1b2c3',
      feishuAppSecret: 'sec_123456',
      feishuChatId: 'oc_group001',
      alias: 'demo-shop',
      repo: demoDir,
      prefix: 'DS',
      mode: 'business',
      bindChatToProject: true,
    });

    expect(readEnvVar(generated, 'FEISHU_APP_ID')).toBe('cli_a1b2c3');
    expect(readEnvVar(generated, 'FEISHU_CHAT_ID')).toBe('oc_group001');
    expect(readEnvVar(generated, 'PIPELINE_DEFAULT_REPO')).toBe('demo-shop');
    expect(readEnvVar(generated, 'PIPELINE_DEFAULT_ROUTE')).toBe('run');
    const token1 = readEnvVar(generated, 'CONSOLE_TOKEN');
    expect(token1 && token1.length >= 16).toBe(true);

    // Optional services in .env.example remain commented out so fresh installs pass doctor
    expect(readEnvVar(generated, 'GITLAB_URL')).toBeNull();
    expect(readEnvVar(generated, 'JENKINS_URL')).toBeNull();
    expect(readEnvVar(generated, 'BITABLE_APP_TOKEN')).toBeNull();

    const projects = JSON.parse(readEnvVar(generated, 'PIPELINE_PROJECTS')!) as Record<string, { repo: string; prefix: string; chatId?: string }>;
    expect(Object.keys(projects)).toEqual(['demo-shop']);
    expect(projects['demo-shop'].prefix).toBe('DS');
    expect(projects['demo-shop'].chatId).toBe('oc_group001');

    // Re-running preserves existing CONSOLE_TOKEN
    const rerun = applyInitEnv(generated, {
      feishuAppId: 'cli_a1b2c3',
      feishuAppSecret: 'sec_123456',
      feishuChatId: 'oc_group002',
      alias: 'demo-shop',
      repo: demoDir,
      prefix: 'DS',
      mode: 'business',
    });
    expect(readEnvVar(rerun, 'CONSOLE_TOKEN')).toBe(token1);
  });

  it('writes mode-specific PIPELINE.md without clobbering existing user files, and updates default CLI config idempotently', () => {
    const bizRepo = path.join(tmpRoot, 'biz-repo');
    fs.mkdirSync(bizRepo, { recursive: true });
    const first = ensureProjectProfileForMode(bizRepo, 'biz-repo', 'business');
    expect(first.created).toBe(true);
    expect(readProfile(bizRepo)?.audience).toBe('business');

    // Custom edit is never overwritten
    fs.appendFileSync(first.filePath, '\n# custom-marker\n', 'utf-8');
    const second = ensureProjectProfileForMode(bizRepo, 'biz-repo', 'pipeline');
    expect(second.created).toBe(false);
    expect(fs.readFileSync(first.filePath, 'utf-8')).toContain('# custom-marker');

    const sel1 = selectDefaultCliInConfig('claude');
    expect(sel1.profileId).toBe('legacy-claude');
    expect(readConfiguration().global.default).toBe('legacy-claude');
    const sel2 = selectDefaultCliInConfig('claude');
    expect(sel2.revision).toBe(sel1.revision);
  });

  it('provisions a working git-initialized demo-shop repo whose shortcut script executes cleanly, and validates examples/', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const demoDir = provisionDemoWorkspace(path.join(tmpRoot, 'demo-shop'));
    expect(fs.existsSync(path.join(demoDir, '.git'))).toBe(true);
    expect(readProfile(demoDir)?.audience).toBe('business');

    const demoSpecs = parseShortcutsManifest(fs.readFileSync(path.join(demoDir, 'docs/pipeline/shortcuts.json'), 'utf-8'));
    expect(demoSpecs.map((s) => s.id)).toEqual(['shop-quota-demo', 'spu-quick-check']);

    const sheetOutDir = path.join(tmpRoot, 'sheet-out');
    const stdout = execFileSync(process.execPath, [path.join(demoDir, 'docs/pipeline/shortcuts/quota-snapshot.mjs')], {
      cwd: demoDir,
      encoding: 'utf-8',
      env: { ...process.env, PIPELINE_SHEET_DIR: sheetOutDir },
    });
    const parsedOut = parseShortcutOutput(stdout);
    expect(parsedOut.mode).toBe('direct');
    if (parsedOut.mode === 'direct') {
      expect(parsedOut.summary).toContain('204');
    }
    expect(fs.existsSync(path.join(sheetOutDir, '示例店铺额度快照.csv'))).toBe(true);

    const spuStdout = execFileSync(process.execPath, [path.join(demoDir, 'docs/pipeline/shortcuts/spu-check.mjs')], {
      cwd: demoDir,
      encoding: 'utf-8',
      env: { ...process.env, PIPELINE_USER_TEXT: '快查商品 ALX060816' },
    });
    const parsedSpu = parseShortcutOutput(spuStdout);
    expect(parsedSpu.mode).toBe('interpret');
    if (parsedSpu.mode === 'interpret') {
      expect(parsedSpu.facts).toContain('pending_manual_review');
    }

    // Verify P1 repo structure: scripts/internal archive, Dockerfile, docker-compose.yml, and GitHub Actions CI workflow
    expect(fs.existsSync(path.join(repoRoot, 'scripts/README.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'scripts/internal/acceptance-trace.ts'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'Dockerfile'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'docker-compose.yml'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, '.github/workflows/ci.yml'))).toBe(true);

    // Validate examples/ JSON files & example shortcut script
    const minPerm = JSON.parse(fs.readFileSync(path.join(repoRoot, 'examples/feishu-permissions.minimal.json'), 'utf-8')) as {
      scopes: { tenant: string[]; user: string[] };
    };
    const fullPerm = JSON.parse(fs.readFileSync(path.join(repoRoot, 'examples/feishu-permissions.full.json'), 'utf-8')) as {
      scopes: { tenant: string[]; user: string[] };
    };
    expect(minPerm.scopes.tenant).toContain('im:message.group_at_msg');
    expect(minPerm.scopes.tenant).toContain('im:chat:readonly');
    expect(fullPerm.scopes.tenant).toContain('sheets:spreadsheet');
    expect(fullPerm.scopes.tenant).toContain('bitable:app');

    const exSpecs = parseShortcutsManifest(
      fs.readFileSync(path.join(repoRoot, 'examples/business-assistant/shortcuts.json'), 'utf-8'),
    );
    expect(exSpecs[0].id).toBe('daily-health-summary');
    const exStdout = execFileSync(
      process.execPath,
      [path.join(repoRoot, 'examples/business-assistant/shortcuts/daily-report.mjs')],
      { encoding: 'utf-8', env: { ...process.env, PIPELINE_SHEET_DIR: sheetOutDir } },
    );
    expect(parseShortcutOutput(exStdout).mode).toBe('direct');

    // Dry-run CLI wizard end-to-end without modifying real .env
    const dryStdout = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        path.join(repoRoot, 'scripts/init.ts'),
        '--non-interactive',
        '--dry',
        '--app-id',
        'cli_drytest',
        '--app-secret',
        'sec_drytest',
        '--chat-id',
        'oc_drychat',
        '--demo',
        '--cli',
        'claude',
      ],
      { cwd: repoRoot, encoding: 'utf-8' },
    );
    expect(dryStdout).toContain('[--dry 预览模式]');
    expect(dryStdout).toContain('legacy-claude');
    expect(dryStdout).toContain('oc_drychat');
  });
});
