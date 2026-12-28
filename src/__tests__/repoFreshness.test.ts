import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearFreshnessCache, formatRepoFreshnessHint, inspectRepoFreshness } from '../repoFreshness.js';

let tmpRoot: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function setupRepoPair(): { bare: string; work: string; other: string } {
  const bare = path.join(tmpRoot, 'remote.git');
  const work = path.join(tmpRoot, 'work');
  const other = path.join(tmpRoot, 'other');
  fs.mkdirSync(bare, { recursive: true });
  git(bare, ['init', '--bare', '-q', '-b', 'main']);

  git(tmpRoot, ['clone', '-q', bare, work]);
  git(work, ['config', 'user.email', 'test@local']);
  git(work, ['config', 'user.name', 'Tester']);
  fs.writeFileSync(path.join(work, 'README.md'), 'v1\n', 'utf-8');
  git(work, ['add', '.']);
  git(work, ['commit', '-q', '-m', 'init v1']);
  git(work, ['push', '-q', '-u', 'origin', 'main']);

  git(tmpRoot, ['clone', '-q', bare, other]);
  git(other, ['config', 'user.email', 'ci@local']);
  git(other, ['config', 'user.name', 'CI']);
  return { bare, work, other };
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-freshness-'));
  clearFreshnessCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearFreshnessCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('inspectRepoFreshness（业务仓库只读代码新鲜度探测）', () => {
  it('非 git 目录安全返回 null，格式化函数返回空串', async () => {
    const info = await inspectRepoFreshness(tmpRoot);
    expect(info).toBeNull();
    expect(formatRepoFreshnessHint(info)).toBe('');
  });

  it('与远端同步时返回 behind=0 与基线提示；远端有新提交时只读 fetch 探测出落后数且不改动工作区', async () => {
    const { work, other } = setupRepoPair();
    const syncInfo = await inspectRepoFreshness(work, { now: 1_000_000 });
    expect(syncInfo).toMatchObject({ branch: 'main', upstream: 'origin/main', behind: 0, ahead: 0, fetched: true });
    expect(formatRepoFreshnessHint(syncInfo)).toContain('已与 origin/main 同步');

    // 在 work 留一个未提交脏文件，验证 fetch 绝不破坏工作区
    fs.writeFileSync(path.join(work, 'local-dirty.txt'), 'keep me', 'utf-8');
    const headBefore = git(work, ['rev-parse', 'HEAD']);

    // 另一端推送 2 个新提交
    fs.writeFileSync(path.join(other, 'README.md'), 'v2\n', 'utf-8');
    git(other, ['add', '.']);
    git(other, ['commit', '-q', '-m', 'feat: update image gate rule']);
    fs.writeFileSync(path.join(other, 'README.md'), 'v3\n', 'utf-8');
    git(other, ['add', '.']);
    git(other, ['commit', '-q', '-m', 'fix: require low risk image']);
    git(other, ['push', '-q', 'origin', 'main']);

    // 在 10 分钟节流窗口内不会重复 fetch，因此仍看到 behind=0
    const cached = await inspectRepoFreshness(work, { now: 1_000_000 + 60_000 });
    expect(cached?.fetched).toBe(false);
    expect(cached?.behind).toBe(0);

    // 超过节流窗口后触发只读 fetch，准确发现落后 2 个提交，且本地 HEAD 与脏文件完好无损
    const stale = await inspectRepoFreshness(work, { now: 1_000_000 + 11 * 60_000 });
    expect(stale?.fetched).toBe(true);
    expect(stale?.behind).toBe(2);
    expect(stale?.latestRemoteSubject).toContain('fix: require low risk image');
    expect(git(work, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(fs.readFileSync(path.join(work, 'local-dirty.txt'), 'utf-8')).toBe('keep me');

    const hint = formatRepoFreshnessHint(stale);
    expect(hint).toContain('落后远端 origin/main 共 2 个提交');
    expect(hint).toContain('git show origin/main:<相对路径>');
  });

  it('PIPELINE_REPO_FETCH=off 时跳过网络 fetch', async () => {
    const { work } = setupRepoPair();
    vi.stubEnv('PIPELINE_REPO_FETCH', 'off');
    const info = await inspectRepoFreshness(work);
    expect(info?.fetched).toBe(false);
    expect(info?.behind).toBe(0);
  });
});
