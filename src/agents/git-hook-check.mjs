// 检查器随钩子目录逐字节安装，只读本仓 writer claims 和扩窗台账。
// 新增相对导入时同步 src/control/project-git-hooks.mjs 的闭包清单。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canExtendScope, evaluateCommitPaths, evaluateManagedWrite, nulPaths } from '../domain/path-policy.mjs';
import { readScopeExtensions, ScopeExtensionLedgerUnreadable } from './path-scope-extensions.mjs';

const active = "('reserved','attempted','confirmed')";
const diff = ['--no-ext-diff', '--no-textconv', '--'];
const git = (args, maxBuffer = 2_000_000) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] });
const blocked = (rule, detail) => {
  console.error(JSON.stringify({ status: 'blocked', rule }));
  console.error(detail);
  process.exitCode = 1;
};

try {
  const [gitDir, common] = git(['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'])
    .trimEnd().split('\n');
  const database = path.join(common, 'xieshu-v2', 'writer-claims.sqlite');
  let claim;
  if (existsSync(database)) {
    const db = new DatabaseSync(database, { readOnly: true, timeout: 10_000 });
    try {
      // 未写入任务绑定的版本建立的 claims 库没有绑定表：其中的工作树都不受管。
      const key = createHash('sha256').update(realpathSync.native(gitDir)).digest('hex');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='readonly_workspaces'").get() &&
          db.prepare('SELECT 1 FROM readonly_workspaces WHERE git_dir_key=?').get(key)) {
        throw new Error('只读验收工作树禁止提交与推送');
      }
      const bound = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer_bindings'").get();
      if (bound) {
        claim = db.prepare(`SELECT o.workflow_id AS workflowId, o.slice_id AS sliceId, o.repository, b.role, b.base_sha AS baseSha, b.path_policy AS pathPolicy
          FROM writer_operations o JOIN writer_bindings b ON b.operation_id=o.operation_id
          WHERE o.git_dir_key=? AND o.phase IN ${active}`).get(key);
      }
    } finally {
      db.close();
    }
  }
  // 主检出、澄清树、审查树和没有绑定的 claim 不受管：与未安装钩子时一致。
  if (claim) {
    const policy = JSON.parse(claim.pathPolicy);
    const taskId = claim.role === 'slice' ? claim.workflowId + '/' + claim.sliceId : claim.workflowId;
    if (evaluateManagedWrite({managed: true, policy, repository: policy?.repository, taskId,
      expectedDigest: policy?.digest}).status !== 'allowed' || policy.repository.toLowerCase() !== claim.repository) {
      throw new Error('任务绑定的路径策略无效');
    }
    const hook = process.argv[2];
    if (hook === 'pre-push') {
      const token = path.join(common, 'xieshu-v2', 'git-hooks', 'push-token');
      // 令牌缺失或与注入值不同都拒绝：受控推送同样被拦。
      if (!process.env.XIESHU_PUSH_TOKEN || !existsSync(token) ||
          readFileSync(token, 'utf8').trim() !== process.env.XIESHU_PUSH_TOKEN) {
        blocked('block-direct-push', '协枢受管工作树不接受直接 git push：候选由平台受控发布。' +
          '请只提交到本地分支，按简报回报 XIESHU_CANDIDATE；不要用 --no-verify 绕过。');
      }
    } else {
      // 保留 Git 的 GIT_INDEX_FILE。按索引中的仓内路径核对前缀，符号链接只按链接条目本身核对。
      const paths = nulPaths(git(['--no-replace-objects', 'diff', '--cached', '--name-only', '-z', '--no-renames',
        '--ignore-submodules=none', ...diff]));
      const extensible = claim.role === 'delivery' && claim.sliceId === 'delivery' && canExtendScope(policy);
      const extensions = extensible ? readScopeExtensions(common, policy.repository, policy) : [];
      const { sensitive, outside } = evaluateCommitPaths(paths, policy, extensions);
      const scopeExtension = extensible && 'npm run project -- path-policy ' + policy.repository + ' <扩窗配置.json>';
      // 敏感路径的警告形态保持不变；另有越界路径时才报告 blocked。
      if (sensitive.length || outside.length) {
        console.error(JSON.stringify({ status: outside.length ? 'blocked' : 'warning', taskId: policy.taskId,
          version: policy.version, violations: sensitive, ...(outside.length && { outside }),
          ...(outside.length && scopeExtension && {scopeExtension}) }));
      }
      if (outside.length) {
        console.error('xieshu path policy: 以下路径超出该任务的允许范围，提交已阻断：\n' + outside.map(file => '  ' + file).join('\n') +
          (scopeExtension ? '\n若任务确需这些普通路径，请由操作员在可信控制树追加扩窗：' + scopeExtension : '') +
          '\n只提交任务范围内的改动；不要用 --no-verify 绕过，超出范围的候选在发布前仍会被拒绝。');
      }
      let status = outside.length ? 1 : 0;
      try {
        git(['diff', '--cached', '--check', ...diff], 32 * 1024 * 1024);
      } catch (error) {
        process.stderr.write(error.stdout + error.stderr);
        status = 1;
      }
      process.exitCode = status;
    }
  }
} catch (error) {
  // claims 库忙等 10 秒后仍不可读，或绑定损坏：拒绝本次操作并提示重试，不放行。
  blocked(process.argv[2] === 'pre-push' ? 'block-direct-push' : 'staged-diff',
    error instanceof ScopeExtensionLedgerUnreadable ? error.message
      : 'xieshu git hooks: 无法核对本工作树的 writer claims（' + error.message + '），本次操作被拒绝。请稍后重试；不要用 --no-verify 绕过。');
}
