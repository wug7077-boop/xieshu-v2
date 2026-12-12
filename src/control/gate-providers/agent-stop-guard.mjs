import { isStopGuardEnabled, readExecutionConfig } from '../config-read.mjs';
import { hasActiveRepoStopGuard, inspectStopGuardBinding, planStopGuardHooks, usesDefaultStopRegistry } from '../stop-guard-hook.mjs';
import { smokeStopGuard } from '../stop-guard-smoke.mjs';
import { defineGate, worstStatus } from './index.mjs';

const id = 'agent-stop-guard';
const hookStates = {pass: 'pending', missing: 'uninstalled', disabled: 'disabled',
  drifted: 'invalid', conflict: 'invalid', unknown: 'unknown'};

async function health({statePath, registration, tree, homeDir, env = process.env}) {
  const {repository} = registration.profile;
  const enabled = await readExecutionConfig(statePath, store => isStopGuardEnabled(store, repository));
  const options = {statePath, homeDir, env, acceptDefaultRegistry: usesDefaultStopRegistry(tree.path, statePath)};
  const hooks = {
    user: planStopGuardHooks('status', tree.path, {...options, user: true}),
    repository: planStopGuardHooks('status', tree.path, options),
  };
  const binding = inspectStopGuardBinding(tree, repository);
  const agents = Object.keys(hooks.repository.agents).map(agent => {
    const local = hooks.repository.agents[agent].status;
    const user = hooks.user.agents[agent].status;
    // 用户级 Stop 只向可执行的仓级 Hook 让位，禁用或损坏的仓级配置仍保留在证据中。
    if (hasActiveRepoStopGuard(tree.path, agent, statePath, {env})) return {agent, status: hookStates[local], source: '仓级'};
    if (user === 'pass' || local === 'missing') return {agent, status: hookStates[user], source: '用户级'};
    return {agent, status: hookStates[local], source: '仓级'};
  });
  const installation = worstStatus(...agents.map(row => row.status));
  const status = !enabled ? 'disabled' : binding.status === 'pass' ? installation : binding.status;
  const details = agents.map(({agent, status, source}) => agent + ' ' + {
    pending: source + '已安装', uninstalled: '未安装', disabled: '已禁用', invalid: '配置失效', unknown: '未知',
  }[status]);
  const detail = [enabled ? '仓级 Stop Guard已启用' : '仓级 Stop Guard已停用', binding.detail, details.join('、')];
  if (status === 'pending') detail.push('等待真实 Stop 执行记录');
  return {status, detail: detail.join('；'), ...(!enabled && {inactive: true}), observedAt: new Date().toISOString(),
    evidence: {plugin: {enabled}, hooks, binding}};
}

export default defineGate({
  id, name: 'Agent Stop Guard · Agent 交卷自检',
  purpose: 'Agent 结束回合前核对受管工作树的改动、任务 ID 和候选提交。',
  timings: [{at: 'submit', effect: '向执行会话返回修复要求；合规候选和明确报告阻塞的任务可结束回合',
    records: 'Agent Stop 回执及工作树私有 Git 目录的连续阻断计数'}],
  health, smoke: smokeStopGuard,
});
