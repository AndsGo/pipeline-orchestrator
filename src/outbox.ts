import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir } from './paths.js';
import type { DataScopeRule } from './rbac/policy.js';
import { detectRestrictedOutboxContent } from './rbac/guard.js';

/**
 * 出件箱：会话要交给人的文件（xlsx / csv / 截图…）写到这里，编排器结束后代为上传发进群/话题。
 * 会话是无人值守沙箱，不该拿飞书 token；由编排器上传（im/v1/files、im/v1/images）是唯一合规通道。
 * 真机由来（2026-09-10）：话题里让会话「把测试结果 xlsx 发到群里」，会话只能给出本机路径。
 * 安全护栏（2026-12-26 真机事故）：模型把 32 个含生产只读库明文密码的 _probe*.py 写进 outbox 被全量刷进大群——
 * 临时探针必须走独立 scratchDir，出件箱强制执行扩展名白名单、临时文件名拦截与敏感凭据扫描。
 */

/** 飞书 IM 文件消息上限：30MB，且不接受空文件 */
export const OUTBOX_MAX_BYTES = 30 * 1024 * 1024;

/** 文本凭据扫描单侧采样上限（≤2MB 全量读，>2MB 读首尾各 1MB，兼顾大表性能与安全） */
const OUTBOX_SCAN_FULL_BYTES = 2 * 1024 * 1024;
const OUTBOX_SCAN_EDGE_BYTES = 1024 * 1024;

/** 允许通过出件箱投递到群/话题的最终用户交付物扩展名白名单 */
export const OUTBOX_ALLOWED_EXTENSIONS = new Set([
  '.xlsx', '.xls', '.csv', '.tsv',
  '.pdf', '.doc', '.docx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp4', '.opus',
  '.zip', '.txt', '.md',
]);

export interface OutboxCollection {
  files: string[];
  skipped: string[];
  blocked: string[];
}

export function outboxDir(runId: string): string {
  return path.join(dataDir(), 'outbox', runId).replace(/\\/g, '/');
}

/** 每轮会话专用的临时工作目录（位于系统临时目录，结束后无条件销毁，绝不上传飞书） */
export function scratchDir(runId: string): string {
  return path.join(os.tmpdir(), 'pipeline-scratch', runId).replace(/\\/g, '/');
}

export const isImage = (name: string): boolean => /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);

/** im/v1/files 的 file_type 枚举只有 opus/mp4/pdf/doc/xls/ppt/stream；xlsx→xls、docx→doc、pptx→ppt，其余（csv/zip/txt…）走 stream */
export function imFileType(name: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.opus') return 'opus';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'doc';
  if (ext === '.xls' || ext === '.xlsx') return 'xls';
  if (ext === '.ppt' || ext === '.pptx') return 'ppt';
  return 'stream';
}

function isPlaceholderSecret(raw: string): boolean {
  const v = raw.trim();
  if (!v) return true;
  if (/^(?:\*+|\.+|x+|X+|_+|-+|\?+|#+)$/.test(v)) return true;
  if (/^(?:<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\}|%[A-Z0-9_]+%)$/.test(v)) return true;
  if (/^\$[A-Z_][A-Z0-9_]*$/i.test(v)) return true;
  if (/^(?:your[_-]?(?:password|secret|key|token)|changeme|placeholder|redacted|example|dummy|none|null|empty|todo|mask(?:ed)?|密码|你的密码|已脱敏)$/i.test(v)) {
    return true;
  }
  return false;
}

/** 扫描文本内容是否包含私钥、数据库连接密码、API Token 或内部凭据引用；命中返回拦截原因 */
export function detectOutboxSecretContent(text: string): string | null {
  if (!text) return null;
  if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(text)) {
    return '疑似包含私钥';
  }
  const uriRe = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^/\s:@'"`]+:([^/\s@'"`]{3,})@[^/\s'"`]+/gi;
  for (const m of text.matchAll(uriRe)) {
    if (!isPlaceholderSecret(m[1])) return '疑似包含数据库连接凭据';
  }
  const quotedAssignRe = /\b(?:password|passwd|pwd|app_secret|appsecret|client_secret|api_secret|api_key|apikey|secret_key|access_key_secret|auth_token|private_key)\s*[:=]\s*(['"`])([^'"`\r\n]{4,})\1/gi;
  for (const m of text.matchAll(quotedAssignRe)) {
    if (!isPlaceholderSecret(m[2])) return '疑似包含敏感凭据';
  }
  const envAssignRe = /\b(?:PGPASSWORD|MYSQL_PWD|REDISCLI_AUTH|FEISHU_APP_SECRET|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GITLAB_TOKEN|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY)\s*=\s*([^\s'"`;#]{4,})/g;
  for (const m of text.matchAll(envAssignRe)) {
    if (!isPlaceholderSecret(m[1])) return '疑似包含敏感凭据';
  }
  if (/\b(?:host|dbname|user)\s*=/i.test(text)) {
    const dsnPwdRe = /\bpassword\s*=\s*([^\s'"`,;){}\]]{4,})/gi;
    for (const m of text.matchAll(dsnPwdRe)) {
      if (!isPlaceholderSecret(m[1])) return '疑似包含数据库连接凭据';
    }
  }
  if (/\b(?:sk-ant-[a-zA-Z0-9_-]{16,}|sk-(?:proj-)?[a-zA-Z0-9]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/.test(text)) {
    return '疑似包含访问令牌';
  }
  if (/(?:production-access\.txt|\.agents[\\/]+local[\\/]+config[\\/]+)/i.test(text)) {
    return '疑似引用内部凭据配置';
  }
  return null;
}

function readSampleForSecretScan(filePath: string, size: number): string {
  if (size <= OUTBOX_SCAN_FULL_BYTES) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(OUTBOX_SCAN_EDGE_BYTES);
    const tail = Buffer.alloc(OUTBOX_SCAN_EDGE_BYTES);
    const headBytes = fs.readSync(fd, head, 0, OUTBOX_SCAN_EDGE_BYTES, 0);
    const tailBytes = fs.readSync(fd, tail, 0, OUTBOX_SCAN_EDGE_BYTES, Math.max(0, size - OUTBOX_SCAN_EDGE_BYTES));
    return `${head.subarray(0, headBytes).toString('utf8')}\n${tail.subarray(0, tailBytes).toString('utf8')}`;
  } finally {
    fs.closeSync(fd);
  }
}

/** 校验文件名是否允许走出件箱发给用户；不允许时返回拦截原因 */
export function blockReasonForOutboxName(name: string): string | null {
  if (/^[._]/.test(name)) return '临时或隐藏文件';
  if (/^(?:probe|tmp|temp|scratch|debug)(?:[_.-]|\d|$)/i.test(name)) return '临时探针文件';
  const ext = path.extname(name).toLowerCase();
  if (!ext || !OUTBOX_ALLOWED_EXTENSIONS.has(ext)) return '非交付文件类型';
  return null;
}

/**
 * 收集可发送的文件（只看一层）：
 * - 非白名单类型、隐藏/临时探针文件、含敏感凭据内容 → 列进 blocked（内部日志拦截并销毁，不刷群通知）
 * - 合法交付物但为空文件或超过大小上限 → 列进 skipped（提示用户未能发出）
 */
export function collectOutbox(
  dir: string,
  maxBytesOrOpts: number | { maxBytes?: number; restrictedScopes?: DataScopeRule[] } = OUTBOX_MAX_BYTES,
): OutboxCollection {
  const maxBytes = typeof maxBytesOrOpts === 'number' ? maxBytesOrOpts : (maxBytesOrOpts.maxBytes ?? OUTBOX_MAX_BYTES);
  const restrictedScopes = typeof maxBytesOrOpts === 'object' ? (maxBytesOrOpts.restrictedScopes ?? []) : [];
  const files: string[] = [];
  const skipped: string[] = [];
  const blocked: string[] = [];
  if (!fs.existsSync(dir)) return { files, skipped, blocked };
  for (const name of fs.readdirSync(dir).sort()) {
    const f = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(f);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const nameBlock = blockReasonForOutboxName(name);
    if (nameBlock) {
      blocked.push(`${name}（${nameBlock}）`);
      continue;
    }
    if (st.size === 0) {
      skipped.push(`${name}（空文件）`);
      continue;
    }
    if (st.size > maxBytes) {
      skipped.push(`${name}（${(st.size / 1024 / 1024).toFixed(1)}MB，超过 ${maxBytes / 1024 / 1024}MB 上限）`);
      continue;
    }
    try {
      const sample = readSampleForSecretScan(f, st.size);
      const secretReason = detectOutboxSecretContent(sample);
      if (secretReason) {
        blocked.push(`${name}（${secretReason}）`);
        continue;
      }
      if (restrictedScopes.length) {
        const restricted = detectRestrictedOutboxContent(sample, restrictedScopes);
        if (restricted) {
          blocked.push(`${name}（命中受限数据域「${restricted.label}」字段 ${restricted.column}）`);
          continue;
        }
      }
    } catch {
      blocked.push(`${name}（内容安全扫描读取失败）`);
      continue;
    }
    files.push(f);
  }
  return { files, skipped, blocked };
}

/** 提示词里告诉会话出件箱在哪、怎么用 */
export function outboxPromptLine(dir: string): string {
  return `要交给用户的文件（仅限表格 / 截图 / PDF / 文档等最终交付物，严禁放入 .py/.sh/.sql 等任何脚本、临时文件或含密码凭据的内容）请写到目录 ${dir}/ 下（已存在，用 Bash 写入即可），并在正文里提一句文件名与内容——结束后我会把该目录里通过安全白名单校验的文件上传并发到用户所在的群/话题（单个 ≤30MB）。不要把文件写到别处再让用户自己去找。`;
}

/** 提示词里告诉会话临时探针脚本与中间数据应该写到独立临时目录 */
export function scratchPromptLine(dir: string): string {
  return `排查过程中需要编写和运行的临时探针脚本（.py / .sh / .sql 等）或中间临时数据，请一律写到专用临时工作目录 ${dir}/ 下（已存在，会话结束后自动销毁，绝不会发到群里），严禁写进出件箱或业务代码仓库。如在 Bash 中使用 heredoc（cat <<'EOF'）写文件遇到权限或语法受限，直接改用 python -c 内联执行或用 python 写入该临时目录即可，无需反复重试 heredoc。`;
}

/** 某目录里在 sinceMs 之后改动过的图片（验收 e2e 截图随结果一起发） */
export function recentImages(dir: string, sinceMs: number): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => isImage(n))
    .map((n) => path.join(dir, n))
    .filter((f) => {
      try {
        const st = fs.statSync(f);
        return st.isFile() && st.size > 0 && st.size <= OUTBOX_MAX_BYTES && st.mtimeMs >= sinceMs;
      } catch {
        return false;
      }
    })
    .sort();
}
