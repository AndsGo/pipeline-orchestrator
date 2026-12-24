---
audience: business
testEnv: none
acceptor: ops
release: none
---
# demo-shop 业务问答与流水线约定

## 全阶段

- 本仓库为内置跨境电商演练项目：模拟商品池属性校验（`src/listingValidator.ts`）、店铺周期发品额度管理（`src/quotaService.ts`）与快照数据（`data/catalog-snapshot.json`）。
- 群内问答默认以业务只读诊断模式运行：定位拦截闸门、给出页面现成止血操作；若存在多种系统改造方案，填入 `reqOptions` 供业务人员点选卡片底部按钮转入需求池。
