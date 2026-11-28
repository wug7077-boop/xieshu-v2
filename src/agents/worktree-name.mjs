import { command, orca } from './native-orca.mjs';

// 显示名只是 Orca 侧的标注：这里永不抛出，失败以 pending 结果交给控制端记录和续办。
const failureReason = error => error?.killed === true || error?.code === 'ETIMEDOUT' ? 'orca-timeout' : 'orca-rejected';
const failureDetail = error => String(error?.message ?? error ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
const sameTree = (tree, {identity, marker, branch}) => tree?.identity?.key === identity &&
  (!marker || tree.comment === marker) && (!branch || tree.branch === branch);

/** 按原生身份回读现值；身份、标记或分支对不上时不给出可写的现值。 */
async function readWorktreeDisplayName(target, { run = command, timeout = 3000 } = {}) {
  try {
    const { result } = await orca((program, args, cwd) => run(program, args, cwd, { timeout }),
      ['worktree', 'show', '--worktree', 'identity:' + target.identity], target.cwd);
    const tree = result.worktree;
    if (!sameTree(tree, target)) {
      return { status: 'pending', reason: 'binding-mismatch', detail: 'Orca 回读的工作树身份、标记或分支与原操作不符' };
    }
    return { status: 'observed', displayName: tree.displayName ?? null };
  } catch (error) {
    return { status: 'pending', reason: failureReason(error), detail: failureDetail(error) };
  }
}

/** 续办既有树时不写入：开关停用且仍用初始名称记为跳过，其余只带回 Orca 现值，由控制端按现值归入。 */
export function observeWorktreeDisplayName({ current, initialName, enableDisplayName }) {
  return !enableDisplayName && (!current || current === initialName)
    ? { status: 'skipped', reason: 'plugin-disabled', observedName: current ?? null }
    : { status: 'observed', displayName: current ?? null };
}

/** 每次调用至多发出一次写入，随后沿同一身份回读；回读不一致时交回待补，不重发。 */
export async function applyWorktreeDisplayName(target, { run = command, timeout = 3000 } = {}) {
  if (!target.name) return { status: 'pending', reason: 'no-planned-name', detail: '没有可用的显示名' };
  const current = await readWorktreeDisplayName(target, { run, timeout });
  if (current.status !== 'observed') return current;
  if (current.displayName === target.name) return { ...current, status: 'confirmed', reason: 'already-set' };
  if (target.expectedDisplayName !== undefined && current.displayName !== target.expectedDisplayName) return current;
  try {
    await orca((program, args, cwd) => run(program, args, cwd, { timeout }),
      ['worktree', 'set', '--worktree', 'identity:' + target.identity, '--display-name', target.name], target.cwd);
  } catch (error) {
    return { status: 'pending', reason: failureReason(error), detail: failureDetail(error), observedName: current.displayName, attempted: true };
  }
  const readback = await readWorktreeDisplayName(target, { run, timeout });
  if (readback.status === 'observed' && readback.displayName === target.name) {
    return { status: 'confirmed', reason: 'orca-readback', displayName: target.name, observedName: target.name, attempted: true };
  }
  return { status: 'pending', reason: 'receipt-unconfirmed', detail: '写入后未能从 Orca 回读到目标显示名',
    observedName: readback.displayName ?? current.displayName, attempted: true };
}
