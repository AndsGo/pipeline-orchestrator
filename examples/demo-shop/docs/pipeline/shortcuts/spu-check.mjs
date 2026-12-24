import fs from 'node:fs';
import path from 'node:path';

const userText = process.env.PIPELINE_USER_TEXT || '';
const m = /\b(AL[A-Z]\d+)\b/i.exec(userText);
const spu = m ? m[1].toUpperCase() : '';
const snapshot = JSON.parse(fs.readFileSync(path.resolve('data/catalog-snapshot.json'), 'utf-8'));
const product = (snapshot.products ?? []).find((p) => p.spu.toUpperCase() === spu);
const shop = product ? (snapshot.shops ?? []).find((s) => s.shopCode === product.shopCode) : null;

console.log(
  JSON.stringify({
    mode: 'interpret',
    title: `${spu || '商品'} 刊登闸门诊断 · demo-shop`,
    facts: product
      ? JSON.stringify({ product, shop, ruleNote: '刊登只认 low 风险 + 店铺剩余额度>0 + 非空 internalColor（不自动拆分规格括号文本）' }, null, 2)
      : `快照 data/catalog-snapshot.json 中未找到 SPU=${spu}，现有示例 SPU 为 ALX060816、ALJ010476、ALX060900。`,
    instruction: '直接用业务语言指出被哪道闸门拦住以及现在页面上怎么处理，不要暴露英文变量名。',
  }),
);
