import { defineGate } from '../../../src/control/gate-providers/index.mjs';

// 独立目录中的第三个 provider：仅声明与探针，用来证明目录注册无需修改页面或路由。
export default defineGate({
  id: 'fixture-gate',
  name: 'Fixture gate · 夹具门禁',
  purpose: '验证通过 provider 目录追加的门禁能被目录与页面自动发现。',
  timings: [{at: 'commit', effect: '只用于目录装配验证，不改变真实提交', records: '本 fixture 无真实执行记录'}],
  async health() {
    return {status: 'pending', detail: 'fixture 没有真实执行证据', observedAt: new Date().toISOString()};
  },
  async smoke() {
    return {verdict: 'passed', scope: '第三 provider 目录', cases: [{
      case: '第三个 provider 被自动发现', expected: 'hit', actual: 'hit', outcome: 'as-expected',
      detail: '来自 XIESHU_GATE_PROVIDER_DIRS 的声明被执行',
    }], checkedAt: new Date().toISOString()};
  },
});
