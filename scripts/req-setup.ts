// 在现有看板多维表格里创建或升级「需求池」表。
//   npx tsx scripts/req-setup.ts            # 首次创建需求池表
//   npx tsx scripts/req-setup.ts --upgrade  # 升级已有需求池表的「提出人/处理人/状态/交付说明」并回填本地需求与同步基线
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as lark from '@larksuiteoapi/node-sdk';
import { BitableBoard } from '../src/bitable/client.js';
import { projectReq } from '../src/bitable/reqSync.js';
import { REQ_FIELDS, REQ_TABLE } from '../src/bitable/schema.js';
import { parseEnvText } from '../src/envKeys.js';
import { listReqs } from '../src/requirements.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) {
  for (const [k, v] of Object.entries(parseEnvText(fs.readFileSync(envPath, 'utf-8')))) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

const upgrade = process.argv.includes('--upgrade');
const { FEISHU_APP_ID, FEISHU_APP_SECRET, BITABLE_APP_TOKEN, BITABLE_REQ_TABLE_ID } = process.env;
if (!FEISHU_APP_ID || !FEISHU_APP_SECRET || !BITABLE_APP_TOKEN) {
  console.error('需要 FEISHU_APP_ID / FEISHU_APP_SECRET / BITABLE_APP_TOKEN');
  process.exit(1);
}

if (upgrade) {
  if (!BITABLE_REQ_TABLE_ID) {
    console.error('缺少 BITABLE_REQ_TABLE_ID，请先运行 npx tsx scripts/req-setup.ts 创建需求池表');
    process.exit(1);
  }
  const board = BitableBoard.fromEnv();
  if (!board) {
    console.error('多维表格配置不完整（需 BITABLE_APP_TOKEN / BITABLE_TICKET_TABLE_ID / BITABLE_NODE_TABLE_ID / BITABLE_REQ_TABLE_ID）');
    process.exit(1);
  }
  const schema = await board.upgradeReqPersonColumns({ recreateIfUpdateBlocked: true });
  console.log(
    `字段检查完成：提出人=${schema.get('提出人')?.type ?? '缺失'}，处理人=${schema.get('处理人')?.type ?? '缺失'}，交付说明=${schema.get('交付说明')?.type ?? '缺失'}（11=人员列，1=文本列）`,
  );
  const reqs = listReqs();
  let ok = 0;
  for (const r of reqs) {
    await projectReq(r);
    ok++;
  }
  console.log(`已回填同步本地需求 ${ok}/${reqs.length} 条到多维表格「需求池」（${BITABLE_REQ_TABLE_ID}），并建立 bitableSync 基线。`);
  process.exit(0);
}

if (BITABLE_REQ_TABLE_ID) {
  console.error(`已配置 BITABLE_REQ_TABLE_ID=${BITABLE_REQ_TABLE_ID}；如需原位升级人员列并回填数据请加 --upgrade，如需重建请先从 .env 移除`);
  process.exit(1);
}

const client = new lark.Client({ appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET });
const res = (await client.bitable.appTable.create({
  path: { app_token: BITABLE_APP_TOKEN },
  data: { table: { name: REQ_TABLE, fields: REQ_FIELDS as never } },
})) as { data?: { table_id?: string } };
const id = res?.data?.table_id;
if (!id) throw new Error('创建需求池表失败');
console.log('需求池表已创建。把下面一行写进 .env：');
console.log(`BITABLE_REQ_TABLE_ID=${id}`);
