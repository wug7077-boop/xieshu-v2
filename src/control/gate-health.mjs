import { realpath } from 'node:fs/promises';
import { precommitGate } from './precommit-gate.mjs';

/** 把控制端命令适配为 precommitGate 需要的 Git 读取器。 */
export function worktreeGit(run) {
  return async (cwd, args, {missing = false} = {}) => {
    try { return (await run('git', args, cwd)).replace(/\n$/, ''); }
    catch (error) {
      if (missing && error.code === 1 && !error.stderr) return undefined;
      throw error;
    }
  };
}

/** 只读观察已绑定工作树上的生产 hook；不调用任何变更操作。 */
export async function observeHook(context, policy) {
  const target = await realpath(context.tree.path);
  const status = await precommitGate('status', {
    target, expectedGitDir: context.resource.gitDir, ...(policy && {policy}),
  }, worktreeGit(context.run));
  return {target, status};
}

/** hook 已启用但缺少真实执行记录时停在待验证，不报告为已验证生效；传入单条规则时按该规则的意图与实际状态判定。 */
export function hookStatus(status) {
  if (status.effective === 'enabled') return 'pending';
  if (status.effective === 'disabled') return 'disabled';
  if (status.effective === 'unavailable') {
    if (status.reason?.includes('已有 hook') || status.reason?.includes('版本') ||
        ['enabled', 'invalid'].includes(status.intended)) return 'invalid';
    return 'unavailable';
  }
  return 'uninstalled';
}
