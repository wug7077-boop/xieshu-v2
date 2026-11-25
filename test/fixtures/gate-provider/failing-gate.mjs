import { defineGate } from '../../../src/control/gate-providers/index.mjs';

// 故障 provider：探针抛错时必须呈现探针故障，不得被折叠成健康。
export default defineGate({
  id: 'failing-gate',
  name: 'Failing gate · 故障门禁',
  purpose: '验证探针异常不会被报告为通过或健康。',
  timings: [{at: 'commit', effect: '无真实效果', records: '无'}],
  async health() { throw new Error('fixture health unavailable'); },
  async smoke() { throw new Error('fixture smoke failed'); },
});
