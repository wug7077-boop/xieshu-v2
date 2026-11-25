import { defineGate } from './index.mjs';

export default defineGate({
  id: 'allowed-paths',
  name: 'Allowed Paths · 路径范围检查',
  purpose: '按交付项目清单或冻结的切片范围核对候选。',
  timings: [{
    at: 'publish',
    effect: '在候选推送前阻断超出授权路径范围的改动。',
    records: '交付项目清单，或切片计划与收集 Run。',
  }],
});
