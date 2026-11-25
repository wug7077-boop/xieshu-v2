import { defineGate } from './index.mjs';

export default defineGate({
  id: 'allowed-paths',
  name: 'Allowed Paths · 路径范围检查',
  purpose: '普通工单默认只按敏感路径核对；严格白名单按工单开工时固定的清单逐文件核对，切片按冻结范围核对。',
  timings: [{
    at: 'publish',
    effect: '启用严格白名单的工单在候选推送前阻断清单外的改动。',
    records: '工单登记中固定的路径白名单，或切片计划与收集 Run。',
  }],
});
