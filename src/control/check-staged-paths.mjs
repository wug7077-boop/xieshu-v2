import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { evaluateCommitPaths, matchesPathPolicyBinding, nulPaths } from '../domain/path-policy.mjs';

try {
  const policy = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (!matchesPathPolicyBinding(policy, policy.repository, policy.taskId, policy.digest)) {
    throw new Error('提交前门禁快照无效');
  }
  // Keep GIT_INDEX_FILE from Git so partial commits use the same index as commit.
  const paths = nulPaths(execFileSync('git', ['--no-replace-objects', 'diff', '--cached', '--name-only', '-z',
    '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--'], {
    encoding: 'utf8', maxBuffer: 2_000_000,
  }));
  const {sensitive, outside} = evaluateCommitPaths(paths, policy);
  if (sensitive.length || outside.length) {
    // 敏感路径的警告形态保持不变；另有越界路径时才报告 blocked。
    console.error(JSON.stringify({status: outside.length ? 'blocked' : 'warning', taskId: policy.taskId,
      version: policy.version, violations: sensitive, ...(outside.length && {outside})}));
  }
  if (outside.length) {
    console.error('xieshu path policy: 以下路径超出该任务的允许范围，提交已阻断：\n' + outside.map(path => '  ' + path).join('\n') +
      '\n只提交任务范围内的改动；不要用 --no-verify 绕过，超出范围的候选在发布前仍会被拒绝。');
    process.exitCode = 1;
  }
} catch (error) {
  console.error('xieshu path policy: ' + error.message);
  process.exitCode = 1;
}
