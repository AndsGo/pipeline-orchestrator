import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * 业务仓库代码新鲜度只读探测：
 * - 按仓库路径做 10 分钟节流，执行无破坏性的轻量 `git fetch --quiet --no-tags`（绝不修改工作区或切换分支）；
 * - 发现本地 HEAD 落后远端追踪分支时，生成提醒块注入提示词，引导会话通过 `git show <upstream>:<path>` 与线上模块版本交叉核验；
 * - 非 Git 仓库、无远端或 fetch 超时均静默返回保守结果，绝不阻断正常业务问答。
 */

export interface RepoFreshness {
  branch: string;
  headSha: string;
  headDate: string;
  upstream?: string;
  behind: number;
  ahead: number;
  latestRemoteSubject?: string;
  latestRemoteDate?: string;
  fetched: boolean;
}

export const DEFAULT_FETCH_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 4000;

const lastFetchAtByRepo = new Map<string, number>();

export function clearFreshnessCache(): void {
  lastFetchAtByRepo.clear();
}

async function runGit(repo: string, args: string[], timeoutMs = 2500): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repo,
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function inspectRepoFreshness(
  repo: string,
  opts?: { fetch?: boolean; fetchTtlMs?: number; fetchTimeoutMs?: number; now?: number },
): Promise<RepoFreshness | null> {
  const absRepo = path.resolve(repo);
  const branch = await runGit(absRepo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headSha = await runGit(absRepo, ['rev-parse', '--short', 'HEAD']);
  const headDate = await runGit(absRepo, ['log', '-1', '--format=%cs', 'HEAD']);
  if (!branch || !headSha || !headDate) return null;

  let upstream = (await runGit(absRepo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])) || undefined;
  if (!upstream && branch !== 'HEAD') {
    const verified = await runGit(absRepo, ['rev-parse', '--verify', '--quiet', `origin/${branch}`]);
    if (verified) upstream = `origin/${branch}`;
  }

  let fetched = false;
  const allowFetch =
    opts?.fetch !== false &&
    process.env.PIPELINE_REPO_FETCH?.trim().toLowerCase() !== 'off' &&
    Boolean(upstream);
  if (allowFetch && upstream) {
    const now = opts?.now ?? Date.now();
    const ttl = opts?.fetchTtlMs ?? DEFAULT_FETCH_TTL_MS;
    const prevFetch = lastFetchAtByRepo.get(absRepo) ?? 0;
    if (now - prevFetch >= ttl) {
      lastFetchAtByRepo.set(absRepo, now);
      const slashIdx = upstream.indexOf('/');
      if (slashIdx > 0) {
        const remote = upstream.slice(0, slashIdx);
        const remoteBranch = upstream.slice(slashIdx + 1);
        const res = await runGit(
          absRepo,
          ['fetch', '--quiet', '--no-tags', remote, remoteBranch],
          opts?.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
        );
        fetched = res !== null;
      }
    }
  }

  let behind = 0;
  let ahead = 0;
  let latestRemoteSubject: string | undefined;
  let latestRemoteDate: string | undefined;
  if (upstream) {
    const counts = await runGit(absRepo, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`]);
    if (counts) {
      const m = /^(\d+)\s+(\d+)$/.exec(counts);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    }
    if (behind > 0) {
      const meta = await runGit(absRepo, ['log', '-1', '--format=%h%x09%cs%x09%s', upstream]);
      if (meta) {
        const [rSha, rDate, ...rest] = meta.split('\t');
        latestRemoteDate = rDate?.trim() || undefined;
        const subj = rest.join('\t').trim();
        latestRemoteSubject = [rSha?.trim(), subj].filter(Boolean).join(' ') || undefined;
      }
    }
  }

  return {
    branch,
    headSha,
    headDate,
    upstream,
    behind,
    ahead,
    latestRemoteSubject,
    latestRemoteDate,
    fetched,
  };
}

export function formatRepoFreshnessHint(info: RepoFreshness | null): string {
  if (!info) return '';
  if (info.behind > 0 && info.upstream) {
    const remoteMeta = [info.latestRemoteSubject, info.latestRemoteDate].filter(Boolean).join('，');
    return `【代码仓库新鲜度提醒】当前本地仓库位于分支 ${info.branch}（HEAD ${info.headSha}，${info.headDate}），落后远端 ${info.upstream} 共 ${info.behind} 个提交${remoteMeta ? `（远端最新：${remoteMeta}）` : ''}。排查涉及近期上线逻辑时，请用 git log HEAD..${info.upstream} 或 git show ${info.upstream}:<相对路径> 核对远端最新代码，并与线上数据库实际运行版本交叉验证，严禁拿过时本地代码误判线上最新规则！`;
  }
  return `【代码仓库基线】当前本地仓库位于 ${info.branch} @ ${info.headSha}（${info.headDate}${info.upstream ? `，已与 ${info.upstream} 同步` : ''}）。`;
}
