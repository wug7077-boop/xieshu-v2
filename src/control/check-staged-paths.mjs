import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { matchesPathPolicyBinding, nulPaths, sensitivePaths } from '../domain/path-policy.mjs';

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
  const violations = sensitivePaths(policy, paths);
  if (violations.length) {
    console.error(JSON.stringify({status: 'blocked', taskId: policy.taskId, version: policy.version, violations}));
    process.exitCode = 1;
  }
} catch (error) {
  console.error('xieshu path policy: ' + error.message);
  process.exitCode = 1;
}
