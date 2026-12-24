import fs from 'node:fs';
import path from 'node:path';

export interface ShopQuota {
  shopCode: string;
  level: string;
  totalQuota: number;
  usedQuota: number;
  updatedAt: string;
}

export function loadShopQuotas(snapshotDir = path.resolve('data')): ShopQuota[] {
  const file = path.join(snapshotDir, 'catalog-snapshot.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as { shops: ShopQuota[] };
  return data.shops;
}

export function getRemainingQuota(shopCode: string, snapshotDir = path.resolve('data')): number {
  const hit = loadShopQuotas(snapshotDir).find((s) => s.shopCode === shopCode);
  return hit ? Math.max(0, hit.totalQuota - hit.usedQuota) : 0;
}
