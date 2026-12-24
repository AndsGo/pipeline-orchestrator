import fs from 'node:fs';
import path from 'node:path';
import { getRemainingQuota } from './quotaService.js';

export interface ProductCandidate {
  spu: string;
  poolId: number;
  title: string;
  riskLevel: 'low' | 'medium' | 'high';
  riskReason?: string;
  internalColor: string | null;
  internalSize: string | null;
  rawAttributes: Record<string, string>;
  normalizationState: 'synced' | 'pending_manual_review';
  shopCode: string;
}

/**
 * 商品刊登前置校验器：
 * 1. 合规闸门：仅允许 riskLevel === "low" 的商品提交刊登；
 * 2. 店铺额度闸门：目标店铺剩余发品额度必须 > 0；
 * 3. 销售属性闸门：刊登页面只读取已审核同步的 internalColor，不会回退读取 rawAttributes["规格"]，也不会自动从括号文本拆分颜色。
 *    - 现成人工处理方式 A：在「产品池管理」中为该池审核补填 internalColor 后重新加载刊登页；
 *    - 现成人工处理方式 B：直接在「新建刊登页 → 销售属性」区域手动勾选颜色后再提交；
 *    - 系统优化方向（需转产品需求）：① 刊登页在 internalColor 为空时回退读取 rawAttributes；或 ② 属性归类流水线支持从「规格」括号文本自动拆分颜色。
 */
export function validateForListing(product: ProductCandidate, snapshotDir = path.resolve('data')): {
  ok: boolean;
  gate?: 'compliance' | 'quota' | 'sales_attribute';
  reason?: string;
} {
  if (product.riskLevel !== 'low') {
    return {
      ok: false,
      gate: 'compliance',
      reason: product.riskReason ?? `侵权风险等级为 ${product.riskLevel}，被合规闸门拦截`,
    };
  }

  const remaining = getRemainingQuota(product.shopCode, snapshotDir);
  if (remaining <= 0) {
    return {
      ok: false,
      gate: 'quota',
      reason: `目标店铺 ${product.shopCode} 本周期发品额度已耗尽（剩余 ${remaining}）`,
    };
  }

  if (!product.internalColor) {
    return {
      ok: false,
      gate: 'sales_attribute',
      reason: `内部颜色属性 internalColor 为空（当前归类状态=${product.normalizationState}，源属性仅有 ${JSON.stringify(product.rawAttributes)}）`,
    };
  }

  return { ok: true };
}

export function loadProductBySpu(spu: string, snapshotDir = path.resolve('data')): ProductCandidate | null {
  const file = path.join(snapshotDir, 'catalog-snapshot.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as { products: ProductCandidate[] };
  return data.products.find((p) => p.spu.toUpperCase() === spu.toUpperCase()) ?? null;
}
