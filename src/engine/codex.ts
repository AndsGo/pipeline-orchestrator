import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_DIR, STAGES } from '../config.js';
import { filterPipelineEnv, type RunOutcome, type TextRunOpts, type ClaudeJsonOpts } from '../runner.js';
import { wireSchema } from '../schema.js';
import { readProfile } from '../profile.js';
import type { Envelope, Stage, StageResult } from '../types.js';
import { codexE2eArgs, e2eBriefLine, e2eEnabledFor } from './e2e.js';
import type { Engine, TextResult } from './types.js';
import { runProcess } from './process.js';
import { parseCodexProgressLine, type ProgressEvent } from '../progress.js';

/**
 * Codex CLI 引擎（`codex exec`，非交互）。与 claude 引擎的差异都收在这里：
 * - 结构化返回：`--output-schema` 传同一份 stage-result schema；最终消息用 `-o` 落文件再解析。
 * - 事件：`--json` 是 JSONL 事件流；thread.started 给会话 id，turn.completed 给 token 用量，turn.failed / error 是失败。
 * - 权限：没有按工具的白名单，只有沙箱级别——白名单含 Write/Edit/Bash 就 workspace-write，否则 read-only。
 * - 成本：Codex 只报 token，价格表来自环境变量（每百万 token 美元）；没配就记 0 并在 result 里注明「未计价」。
 * - 提示词交付：Codex 不认 `/pipeline-<stage>` 斜杠 skill，改为桥接提示词——让它先读插件里那份 SKILL.md 再照做。
 * 事件字段名以 codex-cli 0.152 实测（2026-09-03）为准，解析全部防御式：缺什么就给保守值，绝不抛。
 */

export interface CodexEvent {
  type: string;
  thread_id?: string;
  message?: string;
  error?: { message?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
  item?: { type?: string; text?: string };
}

export interface CodexSummary {
  sessionId?: string;
  turns: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  errorMessage?: string;
  lastAgentText?: string;
  completed?: boolean;
}

/** 把 JSONL 事件流归纳成一份摘要（纯函数，测试用） */
export function summarizeCodexEvents(jsonl: string): CodexSummary {
  const s: CodexSummary = { turns: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, completed: false };
  for (const line of jsonl.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let ev: CodexEvent;
    try {
      ev = JSON.parse(t) as CodexEvent;
    } catch {
      s.errorMessage = 'Codex JSON 事件流损坏'; continue;
    }
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') { s.errorMessage = 'Codex JSON 事件字段不合法'; continue; }
    switch (ev.type) {
      case 'thread.started':
        if (typeof ev.thread_id !== 'string' || !ev.thread_id) s.errorMessage = 'Codex 缺少真实 thread ID';
        else if (s.sessionId && s.sessionId !== ev.thread_id) s.errorMessage = 'Codex 事件流包含不同会话';
        else s.sessionId = ev.thread_id;
        break;
      case 'turn.completed':
        s.completed = !!s.lastAgentText?.trim();
        s.turns += 1;
        s.inputTokens += ev.usage?.input_tokens ?? 0;
        s.cachedInputTokens += ev.usage?.cached_input_tokens ?? 0;
        s.outputTokens += ev.usage?.output_tokens ?? 0;
        break;
      case 'turn.failed':
        s.errorMessage = ev.error?.message ?? s.errorMessage ?? 'turn.failed';
        break;
      case 'error':
        s.errorMessage = ev.message ?? s.errorMessage ?? 'error';
        break;
      case 'item.completed':
        if (ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') { s.lastAgentText = ev.item.text; s.completed = false; }
        break;
      case 'turn.started': s.completed = false; break;
      default:
        break;
    }
  }
  return s;
}

/** token → 美元。价格表：PIPELINE_CODEX_PRICE_IN / _CACHED / _OUT（每百万 token）；没配 → 0 */
export function codexCostUsd(s: CodexSummary, env = process.env): { usd: number; priced: boolean } {
  const pin = Number(env.PIPELINE_CODEX_PRICE_IN ?? 0);
  const pcached = Number(env.PIPELINE_CODEX_PRICE_CACHED ?? env.PIPELINE_CODEX_PRICE_IN ?? 0);
  const pout = Number(env.PIPELINE_CODEX_PRICE_OUT ?? 0);
  const priced = pin > 0 || pout > 0;
  const usd = ((s.inputTokens - s.cachedInputTokens) * pin + s.cachedInputTokens * pcached + s.outputTokens * pout) / 1_000_000;
  return { usd: priced ? Math.max(0, usd) : 0, priced };
}

/**
 * OpenAI 严格结构化输出对 schema 的要求（2026-09-03 真机报错 invalid_json_schema 实测）：
 * 每个 object 的 required 必须列出全部 properties；可选字段改成可空类型；`default` 等关键字不认。
 * 这里把契约 schema 转成严格形态，返回值里的 null 再由 stripNulls 剥回「缺省」——编排器那边一个字不改。
 */
export function toStrictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toStrictSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const s = { ...(schema as Record<string, unknown>) };
  delete s.default;
  delete s.$schema;
  delete s.$id;
  if (s.type === 'object' && s.properties && typeof s.properties === 'object') {
    const props = s.properties as Record<string, unknown>;
    const required = new Set((s.required as string[] | undefined) ?? []);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      const strict = toStrictSchema(v) as Record<string, unknown>;
      if (!required.has(k)) {
        // 可选 → 可空：type 数组补 null；anyOf/oneOf 补一个 {type:null}
        if (typeof strict.type === 'string') strict.type = [strict.type, 'null'];
        else if (Array.isArray(strict.type)) strict.type = [...new Set([...(strict.type as string[]), 'null'])];
        else if (Array.isArray(strict.anyOf)) strict.anyOf = [...(strict.anyOf as unknown[]), { type: 'null' }];
        else if (Array.isArray(strict.oneOf)) strict.oneOf = [...(strict.oneOf as unknown[]), { type: 'null' }];
      }
      out[k] = strict;
    }
    s.properties = out;
    s.required = Object.keys(props);
    s.additionalProperties = false;
  }
  if (s.items) s.items = toStrictSchema(s.items);
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(s[key])) s[key] = (s[key] as unknown[]).map(toStrictSchema);
  }
  return s;
}

/**
 * 严格模式下「原本可选」的字段回来是 null，契约里它们是「缺省」，要剥掉；
 * 「原本必填且允许 null」的字段（如 axes.spec.worst）必须保留 null，否则校验报缺字段（2026-09-03 探针实测）。
 * 所以按原 schema 走：只剥原 required 之外的 null。
 */
export function stripOptionalNulls<T>(v: T, schema: unknown): T {
  const s = (schema ?? {}) as { type?: unknown; properties?: Record<string, unknown>; required?: string[]; items?: unknown };
  if (Array.isArray(v)) return v.map((x) => stripOptionalNulls(x, s.items)) as unknown as T;
  if (v && typeof v === 'object') {
    const required = new Set(s.required ?? []);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === null && !required.has(k)) continue;
      out[k] = x === null ? null : stripOptionalNulls(x, s.properties?.[k]);
    }
    return out as T;
  }
  return v;
}

/** 工具白名单 → 沙箱级别 */
export function sandboxFor(tools: string): 'read-only' | 'workspace-write' {
  return /\b(Write|Edit|Bash|NotebookEdit)\b/.test(tools) ? 'workspace-write' : 'read-only';
}

/**
 * codex exec 的沙箱参数：默认 `-s <级别>`；但 extraArgs 里若已有 `--approve-for-me`（e2e 路径用它治沙箱）
 * 就不能再给 -s——CLI 判二者互斥（2026-09-07 LS-016 实测：review 配 codex + e2e 时两者同传，
 * 报 "the argument '--sandbox <SANDBOX_MODE>' cannot be used with '--approve-for-me'"，review 阶段整轮失败）。
 */
export function sandboxArgs(sandbox: 'read-only' | 'workspace-write', extraArgs?: string[]): string[] {
  return (extraArgs ?? []).includes('--approve-for-me') ? [] : ['-s', sandbox];
}

/**
 * Claude 斜杠 skill 提示词 → Codex 桥接提示词：让它先完整读插件里的 SKILL.md 再照做。
 * `${CLAUDE_PLUGIN_ROOT}` 与 superpowers 引用在文里说明；非斜杠提示词原样返回。
 */
export function bridgePrompt(prompt: string, pluginDir = PLUGIN_DIR, cwd?: string): string {
  const m = /^\/([A-Za-z][\w-]*)\s*([\s\S]*)$/.exec(prompt.trim());
  if (!m) return prompt;
  const skillFile = path.join(pluginDir, 'skills', m[1], 'SKILL.md').replace(/\\/g, '/');
  const home = os.homedir().replace(/\\/g, '/');
  const root = cwd?.replace(/\\/g, '/');
  return [
    `你是开发流水线的执行者，本次任务由 skill「${m[1]}」定义。先完整读取 ${skillFile}，然后严格按它执行。`,
    `读 skill 时的约定：文中 \${PIPELINE_PLUGIN_ROOT}（兼容 \${CLAUDE_PLUGIN_ROOT}）指 ${pluginDir.replace(/\\/g, '/')}；文中引用的 superpowers:<名字> skill，优先读 ${home}/.codex/superpowers 或 ${home}/.codex/skills 下同名目录的 SKILL.md。缺少必需 skill、子代理或工具时必须报告 BLOCKED，不得自行替代。`,
    // 工作根钉死（2026-09-04 实测：评审为跑 git diff 溜进主检出，把 30-review-r1.md 写去了主检出而非本工单 worktree）
    ...(root
      ? [
          `**工作根目录是 ${root}（本工单的 git worktree）。所有产物文件写在这个目录下的相对路径；需要跨 worktree/主检出读信息可以，但绝不要 cd 过去写文件。** 若 base 指向的提交不在本 worktree 历史里，用 \`git -C ${root} ...\` 在本目录内比较，不要切换工作目录。`,
        ]
      : []),
    `参数：${m[2].trim() || '（无）'}`,
    `最终回复必须是且仅是符合给定 JSON Schema 的对象；产物文件按 skill 要求写进${root ? '上述工作根目录' : '仓库'}。`,
  ].join('\n');
}

interface ExecOpts {
  cwd: string;
  prompt: string;
  sandbox: 'read-only' | 'workspace-write';
  model?: string;
  effort?: string;
  windowsSandbox?: import('./configuration.js').WindowsSandbox;
  schema?: object;
  resumeSessionId?: string;
  timeoutMs: number;
  /** 追加的 codex 参数（浏览器 e2e 的 MCP 声明与自动审批） */
  extraArgs?: string[];
  onProgress?: (event: ProgressEvent) => void;
  extraEnv?: Record<string, string>;
}

interface ExecOutcome {
  summary: CodexSummary;
  lastMessage: string;
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

function codexModel(): string | undefined {
  return process.env.PIPELINE_CODEX_MODEL || undefined; // 不配就用 ~/.codex/config.toml 的默认模型
}

/**
 * 怎么起 codex：绝不能经 shell。首版用 spawn(..., { shell: true })，Node 在该模式下把参数直接空格拼接、不加引号，
 * 带空格/换行/中文的提示词被 cmd 拆成一串参数，LS-014 的 Codex 评审第一秒就死于「unexpected argument」（2026-09-04）。
 * Windows 上又不能无 shell 直接 spawn .cmd（Node 的 EINVAL 防护），所以找到 npm 全局装的 codex.js 用 node 直接跑。
 * PIPELINE_CODEX_BIN 可显式指定（.js 用 node 跑，其它当可执行文件）。
 */
export function codexCommand(env = process.env, execPath = process.execPath, exists: (p: string) => boolean = fs.existsSync): { cmd: string; prefix: string[] } {
  const bin = env.PIPELINE_CODEX_BIN;
  if (bin) return bin.endsWith('.js') ? { cmd: execPath, prefix: [bin] } : { cmd: bin, prefix: [] };
  const globalJs = path.join(path.dirname(execPath), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (exists(globalJs)) return { cmd: execPath, prefix: [globalJs] };
  // 找不到全局脚本：非 Windows 直接叫 codex；Windows 只能试 codex.cmd（大概率 EINVAL，错误会原样冒出来提示配 PIPELINE_CODEX_BIN）
  return process.platform === 'win32' ? { cmd: 'codex.cmd', prefix: [] } : { cmd: 'codex', prefix: [] };
}

/** Use the orchestrator's configured native home across terminal/watchdog hosts. */
export function codexEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source };
  if (env.PIPELINE_CODEX_HOME?.trim()) env.CODEX_HOME = path.resolve(env.PIPELINE_CODEX_HOME.trim());
  delete env.CODEX_THREAD_ID; delete env.CODEX_SESSION_ID;
  return env;
}

async function execCodex(o: ExecOpts): Promise<ExecOutcome> {
  const tag = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const lastFile = path.join(os.tmpdir(), `pipeline-codex-last-${tag}.txt`);
  const schemaFile = o.schema ? path.join(os.tmpdir(), `pipeline-codex-schema-${tag}.json`) : null;
  if (schemaFile && o.schema) fs.writeFileSync(schemaFile, JSON.stringify(o.schema), 'utf-8');
  const common = [
    '--json',
    '--skip-git-repo-check',
    ...(o.resumeSessionId ? [] : ['-C', o.cwd]),
    ...(o.resumeSessionId ? ['-c', `sandbox_mode="${o.sandbox}"`] : sandboxArgs(o.sandbox, o.extraArgs)),
    ...(o.model && o.model !== '@cli-default' ? ['-m', o.model] : []),
    ...(o.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(o.effort === 'max' ? 'xhigh' : o.effort)}`] : []),
    ...(o.windowsSandbox ? ['-c', `windows.sandbox=${JSON.stringify(o.windowsSandbox)}`] : []),
    ...(schemaFile ? ['--output-schema', schemaFile] : []),
    '-o',
    lastFile,
    ...(o.extraArgs ?? []),
  ];
  const args = o.resumeSessionId ? ['exec', 'resume', ...common, o.resumeSessionId, '-'] : ['exec', ...common, '-'];
  const { cmd, prefix } = codexCommand();
  try {
    const env = { ...codexEnvironment(), ...filterPipelineEnv(o.extraEnv) };
    // Authentication/configuration remain native; a new CLI must not inherit the
    // hosting Codex agent's thread identity and accidentally join its agent tree.
    const result = await runProcess(cmd, [...prefix, ...args], {
      cwd: o.cwd,
      stdin: o.prompt,
      timeoutMs: o.timeoutMs,
      env,
      ...(o.onProgress
        ? {
            onStdoutLine: (line) => {
              const ev = parseCodexProgressLine(line);
              if (ev) o.onProgress?.(ev);
            },
          }
        : {}),
    });
    const lastMessage = fs.existsSync(lastFile) ? fs.readFileSync(lastFile, 'utf8') : '';
    return { summary: summarizeCodexEvents(result.stdout), lastMessage, exitCode: result.code, stderr: result.stderr, stdout: result.stdout };
  } finally {
    for (const file of [lastFile, schemaFile]) if (file && fs.existsSync(file)) fs.unlinkSync(file);
  }
}

/** 把一次执行的结果装进编排器认的 Envelope */
export function toEnvelope(r: ExecOutcome, parseStructured: boolean, originalSchema: unknown = parseStructured ? JSON.parse(wireSchema()) : undefined, priceTokens = true): Envelope {
  const { summary } = r;
  // Native defaults have no reliable model ID in this protocol. A fixed
  // model price table cannot price the dynamically selected model.
  const cost = priceTokens ? codexCostUsd(summary) : { usd: 0, priced: false };
  const text = r.lastMessage.trim() || summary.lastAgentText?.trim() || '';
  let error = summary.errorMessage;
  if (!summary.sessionId || summary.turns < 1 || !summary.completed || !text) error ??= 'Codex 缺少真实会话、正常完成事件或最终正文';
  if (r.lastMessage.trim() && summary.lastAgentText?.trim() && r.lastMessage.trim() !== summary.lastAgentText.trim()) error ??= 'Codex 最终文件与事件正文不一致';
  let failed = !!error || r.exitCode !== 0;
  let structured: StageResult | undefined;
  if (parseStructured && !failed && text) {
    try {
      structured = stripOptionalNulls(JSON.parse(text) as StageResult, originalSchema);
    } catch {
      failed = true; error = 'Codex 最终回复不是 JSON 对象';
    }
  }
  return {
    is_error: failed,
    num_turns: summary.turns,
    total_cost_usd: cost.usd,
    costStatus: cost.priced ? 'reported' : 'unknown',
    session_id: summary.sessionId ?? '',
    structured_output: structured,
    permission_denials: [],
    result: failed ? `Codex 执行失败：${error ?? (r.stderr.trim().slice(0, 300) || `exit ${r.exitCode}`)}` : text,
  };
}

const STAGE_TIMEOUT_MS = 3 * 60 * 60 * 1000;

/**
 * Codex 阶段跑完后把落错位置的工件挪回本工单 worktree（2026-09-04 LS-014/LS-015 两次实测：
 * 提示词里钉死工作根拦不住——Codex 为跑 git diff 溜进主检出后，把 30-review-r1.md 等写去了主检出）。
 * worktree 的 .git 是主检出 .git 的文件，git-common-dir 的父目录就是主检出；把主检出里工单目录下、
 * 本次新出现且 worktree 里没有的文件搬回来。只搬本工单目录，不碰仓库其它文件。
 */
export function reconcileWorktreeArtifacts(repo: string, ticket: string, log: (m: string) => void): void {
  try {
    const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: repo, encoding: 'utf-8' });
    if (common.status !== 0) return;
    const mainRepo = path.dirname(path.resolve(repo, common.stdout.trim()));
    if (path.resolve(mainRepo) === path.resolve(repo)) return; // 不是 worktree，无需搬
    const rel = path.join('docs', 'pipeline', ticket);
    const src = path.join(mainRepo, rel);
    const dst = path.join(repo, rel);
    if (!fs.existsSync(src)) return;
    let moved = 0;
    for (const name of fs.readdirSync(src)) {
      const s = path.join(src, name);
      if (!fs.statSync(s).isFile()) continue; // 只搬文件，prototype/ 等目录不动（预览由 clarify 在 worktree 内生成）
      const d = path.join(dst, name);
      if (fs.existsSync(d)) continue; // worktree 已有的以 worktree 为准，不覆盖
      fs.mkdirSync(dst, { recursive: true });
      fs.renameSync(s, d);
      moved += 1;
    }
    if (moved) log(`Codex 工件回收：从主检出搬回 ${moved} 个到 worktree（${rel}）`);
  } catch (e) {
    log(`Codex 工件回收失败（不影响结果）：${(e as Error).message.slice(0, 160)}`);
  }
}

export const codexEngine: Engine = {
  name: 'codex',
  async runJson(opts: ClaudeJsonOpts): Promise<RunOutcome> {
    if (opts.credentialRef) throw new Error('Codex 凭据由原生配置管理，不支持 credentialRef');
    if (opts.constraintMode !== 'native' && (opts.maxTurns > 0 || opts.budgetUsd > 0)) throw new Error('Codex 无法执行必需的轮数、预算与工具白名单，已阻止调用模型');
    const r = await execCodex({ cwd: opts.cwd, prompt: bridgePrompt(opts.prompt, opts.pluginDir, opts.cwd),
      sandbox: sandboxFor(opts.tools), model: opts.model, effort: opts.effort, windowsSandbox: opts.windowsSandbox,
        schema: toStrictSchema(opts.schema) as object, timeoutMs: opts.timeoutMs ?? STAGE_TIMEOUT_MS,
        extraArgs: opts.tools.includes('mcp__playwright') ? codexE2eArgs(opts.constraintMode === 'native') : undefined });
      return { envelope: toEnvelope(r, true, opts.schema, opts.model !== '@cli-default'), rawStdout: r.stdout };
  },
  async runStage(repo, ticket, stage: Exclude<Stage, 'ci'>, extraArgs = '', modelOverride?: string): Promise<RunOutcome> {
    const cfg = STAGES[stage];
    if (cfg.maxTurns > 0 || cfg.budgetUsd > 0) throw new Error('Codex 无法执行阶段必需的轮数、预算与工具白名单，已阻止调用模型');
    const e2e = e2eEnabledFor(repo, stage);
    const testEnv = e2e ? readProfile(repo)?.testEnv?.url : undefined;
    const base = bridgePrompt(`/pipeline-${stage} ${ticket}${extraArgs ? ' ' + extraArgs : ''}`, PLUGIN_DIR, repo);
    const r = await execCodex({
      cwd: repo,
      prompt: e2e ? `${base}\n${e2eBriefLine(testEnv)}` : base,
      sandbox: sandboxFor(cfg.tools),
      // e2e 走 --ignore-user-config，模型必须显式给：没钉就用最后实测可用的那个（2026-09-05：全局默认曾漂到 CLI 不认的模型）
      model: modelOverride && !/^(opus|sonnet|haiku)$/i.test(modelOverride) ? modelOverride : codexModel(),
      schema: toStrictSchema(JSON.parse(wireSchema())) as object,
      timeoutMs: STAGE_TIMEOUT_MS,
      extraArgs: e2e ? codexE2eArgs() : undefined,
    });
    reconcileWorktreeArtifacts(repo, ticket, (m) => console.log(`[codex] ${new Date().toISOString()} ${m}`));
    return { envelope: toEnvelope(r, true), rawStdout: r.lastMessage };
  },
  async runText(opts: TextRunOpts): Promise<TextResult> {
    if (opts.credentialRef) throw new Error('Codex 凭据由原生配置管理，不支持 credentialRef');
    if (opts.constraintMode !== 'native' && (opts.maxTurns > 0 || opts.budgetUsd > 0)) throw new Error('Codex 无法执行必需的轮数、预算与工具白名单，已阻止调用模型');
    const r = await execCodex({
      cwd: opts.cwd,
      prompt: bridgePrompt(opts.prompt, opts.pluginDir),
      sandbox: sandboxFor(opts.tools),
      model: opts.model,
      effort: opts.effort,
      windowsSandbox: opts.windowsSandbox,
      resumeSessionId: opts.resumeSessionId,
      timeoutMs: opts.timeoutMs ?? 60 * 60 * 1000,
      onProgress: opts.onProgress,
      extraEnv: opts.extraEnv,
    });
    if (opts.resumeSessionId && r.summary.errorMessage && !r.summary.sessionId) {
      // 原生续聊失败保持显式错误，调用方不得自动新建会话替代。
      throw new Error(`codex resume 失败：${r.summary.errorMessage}`);
    }
    const env = toEnvelope(r, false, undefined, opts.model !== '@cli-default');
    return { text: env.result ?? '(无输出)', costUsd: env.total_cost_usd, turns: env.num_turns, isError: env.is_error, sessionId: env.session_id, rawStdout: r.stdout, costStatus: env.costStatus === 'unknown' ? 'unknown' : 'reported' };
  },
};
