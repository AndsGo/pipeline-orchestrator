import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blockReasonForOutboxName,
  collectOutbox,
  detectOutboxSecretContent,
  imFileType,
  isImage,
  outboxDir,
  outboxPromptLine,
  recentImages,
  scratchDir,
  scratchPromptLine,
} from '../outbox.js';
import { Semaphore } from '../semaphore.js';
import type { DaemonContext } from '../daemon/context.js';
import { engineFor } from '../engine/index.js';
import { execAdhoc } from '../daemon/adhoc.js';

vi.mock('../engine/index.js', () => ({ engineFor: vi.fn() }));

const createdDirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
  createdDirs.push(d);
  return d;
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  while (createdDirs.length) {
    const d = createdDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('outbox：会话出件箱 → 编排器代发飞书文件与安全护栏', () => {
  it('file_type 映射：xlsx→xls、docx→doc、pptx→ppt、pdf、mp4、opus；csv/zip/未知走 stream', () => {
    expect(imFileType('结果.xlsx')).toBe('xls');
    expect(imFileType('a.XLS')).toBe('xls');
    expect(imFileType('a.docx')).toBe('doc');
    expect(imFileType('a.pptx')).toBe('ppt');
    expect(imFileType('a.pdf')).toBe('pdf');
    expect(imFileType('a.mp4')).toBe('mp4');
    expect(imFileType('a.opus')).toBe('opus');
    expect(imFileType('a.csv')).toBe('stream');
    expect(imFileType('a.zip')).toBe('stream');
    expect(imFileType('noext')).toBe('stream');
    expect(isImage('shot.PNG')).toBe(true);
    expect(isImage('a.xlsx')).toBe(false);
  });

  it('collectOutbox：合法交付物的空文件与超限进 skipped；子目录忽略；目录不存在返回空', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'ok.csv'), 'a,b\n');
    fs.writeFileSync(path.join(dir, 'empty.txt'), '');
    fs.writeFileSync(path.join(dir, 'big.zip'), Buffer.alloc(11));
    fs.mkdirSync(path.join(dir, 'sub'));
    const r = collectOutbox(dir, 10);
    expect(r.files.map((f) => path.basename(f))).toEqual(['ok.csv']);
    expect(r.skipped).toEqual(['big.zip（0.0MB，超过 0.0000095367431640625MB 上限）', 'empty.txt（空文件）']);
    expect(r.blocked).toEqual([]);
    expect(collectOutbox(path.join(dir, 'nope'))).toEqual({ files: [], skipped: [], blocked: [] });
  });

  it('白名单与临时文件名过滤：拦截 .py/.sh/.sql/.env/_probe*/probe_* 等脚本与探针文件（含 0 字节脚本亦进 blocked 不刷群）', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, '_probe1.py'), 'print(1)');
    fs.writeFileSync(path.join(dir, '_empty_probe.py'), '');
    fs.writeFileSync(path.join(dir, 'probe_scope.py'), 'import psycopg2');
    fs.writeFileSync(path.join(dir, 'probe_output.txt'), 'temp dump');
    fs.writeFileSync(path.join(dir, 'tmp_check.csv'), 'id\n1');
    fs.writeFileSync(path.join(dir, 'query.sql'), 'SELECT 1;');
    fs.writeFileSync(path.join(dir, 'run.sh'), '#!/bin/bash');
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(32));
    fs.writeFileSync(path.join(dir, '店铺发品额度汇总.csv'), '店铺,剩余额度\nJJ025,88\n');
    fs.writeFileSync(path.join(dir, '公告解读说明.md'), '# 速卖通公告改造要点\n正常业务文档');

    expect(blockReasonForOutboxName('_probe1.py')).toBe('临时或隐藏文件');
    expect(blockReasonForOutboxName('probe_scope.py')).toBe('临时探针文件');
    expect(blockReasonForOutboxName('query.sql')).toBe('非交付文件类型');
    expect(blockReasonForOutboxName('店铺发品额度汇总.csv')).toBeNull();

    const r = collectOutbox(dir);
    expect(r.files.map((f) => path.basename(f))).toEqual(['公告解读说明.md', '店铺发品额度汇总.csv']);
    expect(r.skipped).toEqual([]);
    expect(r.blocked).toEqual([
      '.env（临时或隐藏文件）',
      '_empty_probe.py（临时或隐藏文件）',
      '_probe1.py（临时或隐藏文件）',
      'big.bin（非交付文件类型）',
      'probe_output.txt（临时探针文件）',
      'probe_scope.py（临时探针文件）',
      'query.sql（非交付文件类型）',
      'run.sh（非交付文件类型）',
      'tmp_check.csv（临时探针文件）',
    ]);
  });

  it('敏感凭据扫描：拦截含数据库明文密码、连接串、API Key、私钥或内部凭据引用的文件，放行脱敏占位符', () => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, 'leaked_db.txt'),
      "MAIN = dict(host='rds_pg_prod.hbo-erp.com', dbname='hbo_product', user='readonly', password='FakeUnitTestPwd99')",
    );
    fs.writeFileSync(
      path.join(dir, 'leaked_uri.md'),
      '连接方式：postgresql://readonly:RealSecret99@rds_pg_prod.hbo-erp.com:5432/hbo_product',
    );
    fs.writeFileSync(
      path.join(dir, 'leaked_env.csv'),
      'key,val\nFEISHU_APP_SECRET=realFeishuSecretValue123\n',
    );
    fs.writeFileSync(
      path.join(dir, 'leaked_ref.md'),
      '凭据见 .agents/local/config/production-access.txt',
    );
    fs.writeFileSync(
      path.join(dir, 'safe_doc.md'),
      '配置示例：password="***"，连接串 postgresql://user:<password>@localhost:5432/app，请在后台重置密码。',
    );

    expect(detectOutboxSecretContent('-----BEGIN RSA PRIVATE KEY-----\nabc')).toBe('疑似包含私钥');
    expect(detectOutboxSecretContent('token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456')).toBe('疑似包含访问令牌');
    expect(detectOutboxSecretContent('host=db.internal user=ro password=SuperSecretPwd')).toBe('疑似包含数据库连接凭据');
    expect(detectOutboxSecretContent('password="<your_password>"')).toBeNull();

    const r = collectOutbox(dir);
    expect(r.files.map((f) => path.basename(f))).toEqual(['safe_doc.md']);
    expect(r.blocked).toEqual([
      'leaked_db.txt（疑似包含敏感凭据）',
      'leaked_env.csv（疑似包含敏感凭据）',
      'leaked_ref.md（疑似引用内部凭据配置）',
      'leaked_uri.md（疑似包含数据库连接凭据）',
    ]);
  });

  it('outboxDir 与 scratchDir 用正斜杠；提示词明确区分交付出件箱与自动销毁的临时脚本目录', () => {
    const d = outboxDir('run-1');
    const s = scratchDir('run-1');
    expect(d).not.toContain('\\');
    expect(s).not.toContain('\\');
    expect(d.endsWith('/outbox/run-1')).toBe(true);
    expect(s.endsWith('/pipeline-scratch/run-1')).toBe(true);
    expect(s).not.toContain('/outbox/');
    expect(outboxPromptLine(d)).toContain(d);
    expect(outboxPromptLine(d)).toContain('30MB');
    expect(outboxPromptLine(d)).toContain('严禁放入 .py/.sh/.sql');
    expect(scratchPromptLine(s)).toContain(s);
    expect(scratchPromptLine(s)).toContain('自动销毁');
  });

  it('execAdhoc 端到端：创建并在收尾销毁 scratchDir；模型误写入 outbox 的脚本与含密文件被静默拦截销毁且不发群', async () => {
    const root = tmp();
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    vi.stubEnv('PIPELINE_DATA_DIR', path.join(root, 'data'));
    vi.stubEnv('PIPELINE_AGENT_CONFIG_FILE', path.join(root, 'agent-config.json'));

    let capturedScratch = '';
    let capturedOutbox = '';
    const runText = vi.fn(async ({ prompt }: { prompt: string }) => {
      const outMatch = /写到目录 ([^\s]+?\/outbox\/[^\s/]+)\//.exec(prompt);
      const scratchMatch = /专用临时工作目录 ([^\s]+?\/pipeline-scratch\/[^\s/]+)\//.exec(prompt);
      expect(outMatch).not.toBeNull();
      expect(scratchMatch).not.toBeNull();
      capturedOutbox = outMatch![1];
      capturedScratch = scratchMatch![1];
      expect(fs.existsSync(capturedOutbox)).toBe(true);
      expect(fs.existsSync(capturedScratch)).toBe(true);

      // 模拟模型在 scratchDir 写正常探针，同时误在 outbox 写了探针脚本、含密文本及 1 份合法导出表
      fs.writeFileSync(path.join(capturedScratch, 'probe_ok.py'), 'print("in scratch")');
      fs.writeFileSync(path.join(capturedOutbox, '_probe1.py'), "password='FakeUnitTestPwd99'");
      fs.writeFileSync(path.join(capturedOutbox, 'probe_scope.py'), "password='FakeUnitTestPwd99'");
      fs.writeFileSync(path.join(capturedOutbox, '商品清单（12月）.txt'), "host='rds' password='FakeUnitTestPwd99'");
      fs.writeFileSync(path.join(capturedOutbox, '受影响商品清单.csv'), 'product_id,shop\n1005013842763288,JJ025\n');

      return {
        text: '```output-result\n{"summary":"**排查完成。**\\n已导出清单。","detail":"详情","risks":[],"actions":[],"evidence":["主库核实"]}\n```',
        turns: 3,
        costUsd: 0.05,
        isError: false,
        sessionId: 'sess-outbox-guard',
      };
    });
    vi.mocked(engineFor).mockReturnValue({ runText } as never);

    const sentFiles: string[] = [];
    const notifications: string[] = [];
    const logs: string[] = [];
    const ctx = {
      projects: [{ alias: 'odoo-product', repo, prefix: 'OP' }],
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 1 },
      MAIN_CHAT: 'oc_main',
      port: {
        sendOutput: vi.fn(async () => 'om_card_1'),
        sendResult: vi.fn(async () => 'om_res_1'),
        sendFiles: vi.fn(async (_t: string, files: string[]) => {
          const names = files.map((f) => path.basename(f));
          sentFiles.push(...names);
          return { sent: names, failed: [] };
        }),
        notify: vi.fn(async (_t: string, msg: string) => { notifications.push(msg); }),
      },
      sem: new Semaphore(1),
      active: new Map(),
      adhoc: [],
      log: (msg: string) => logs.push(msg),
    } as unknown as DaemonContext;

    const ok = await execAdhoc(ctx, ctx.projects[0], '查影响面并导出清单', '查影响面并导出清单', [], 0, { chat: 'oc_main' });
    expect(ok).toBe(true);
    // 仅合法且不含凭据的 CSV 被发出，脚本与含密文件全部被拦截
    expect(sentFiles).toEqual(['受影响商品清单.csv']);
    // 拦截文件不触发「有文件没能发出」群内打扰通知
    expect(notifications).toEqual([]);
    expect(logs.some((l) => l.includes('出件箱安全拦截') && l.includes('_probe1.py') && l.includes('probe_scope.py') && l.includes('商品清单（12月）.txt'))).toBe(true);
    // 会话结束后 scratchDir 与 outbox 均已被彻底清理
    expect(fs.existsSync(capturedScratch)).toBe(false);
    expect(fs.existsSync(capturedOutbox)).toBe(false);
    expect(scratchPromptLine('/tmp/scratch')).toContain('python -c');
  });

  it('recentImages：只取 since 之后改动的非空图片，按名排序', () => {
    const dir = tmp();
    const old = path.join(dir, 'old.png');
    fs.writeFileSync(old, 'x');
    fs.utimesSync(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    fs.writeFileSync(path.join(dir, 'b.png'), 'x');
    fs.writeFileSync(path.join(dir, 'a.jpg'), 'x');
    fs.writeFileSync(path.join(dir, 'note.md'), 'x');
    fs.writeFileSync(path.join(dir, 'empty.png'), '');
    const since = Date.now() - 10_000;
    expect(recentImages(dir, since).map((f) => path.basename(f))).toEqual(['a.jpg', 'b.png']);
    expect(recentImages(path.join(dir, 'nope'), 0)).toEqual([]);
  });
});
