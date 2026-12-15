import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { openWriterClaims } from '../../agents/writer-claims.mjs';
import { bindWorktreeScope } from '../../domain/path-policy.mjs';
import { applyCodeGovernanceManifest, verifyCodeGovernance } from '../code-governance.mjs';
import { caseResult, probeFailure, smokeFixture, smokeGit, smokeGitEnv } from '../gate-smoke.mjs';
import { runPreToolGuardHook } from '../pretool-guard-hook.mjs';
import { projectGitHooks } from '../project-git-hooks.mjs';
import { openProjectStore } from '../project-store.mjs';
import { defineGate } from './index.mjs';

const exec = promisify(execFile);
const fixtureRepository = 'fixture/code-governance';
const workflowId = 'smoke-code-governance';
const scope = '临时 Git 主仓/受管工作树/只读验收树、本地裸远端、独立 SQLite 登记与项目级 Git 钩子；不接触真实状态';

async function health({ statePath, registration, tree }) {
  const observedAt = new Date().toISOString();
  if (!statePath || !existsSync(statePath)) {
    return { status: 'disabled', inactive: true, detail: '登记库尚未就绪，跳过代码治理诊断', observedAt };
  }
  const { repository } = registration.profile;
  const store = openProjectStore(statePath, { readOnly: true });
  try {
    const binding = store.codeGovernanceBinding(repository);
    if (!binding) {
      return {
        status: 'disabled',
        inactive: true,
        detail: '项目尚未绑定代码治理策略，本门禁按未启用跳过计入总状态',
        observedAt,
      };
    }
    const compliance = verifyCodeGovernance({ cwd: tree.path, store, repository });
    if (compliance.ok) {
      return {
        status: 'healthy',
        detail: `已绑定 ${binding.template}（${binding.tier} 档），本地代码治理静态验真通过`,
        observedAt,
        evidence: { binding, compliance },
      };
    }
    const first = compliance.violations[0];
    return {
      status: 'invalid',
      detail: `代码治理验真未通过（${first?.code ?? 'violation'}）：${first?.message ?? '请运行 xieshu governance verify 核对'}`,
      observedAt,
      evidence: { binding, compliance },
    };
  } catch (error) {
    return { status: 'error', detail: '代码治理健康探针故障：' + error.message, observedAt };
  } finally {
    store.close();
  }
}

function validFixtureManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    template: 'generic-repo@1',
    traits: [],
    tier: 'standard',
    entrypoints: ['README.md'],
    watchGlobs: [],
    protectedPaths: ['docs/code-governance.json'],
    orchestrators: [],
    gates: [
      { id: 'typecheck', slot: 'typecheck', pillar: 'typecheck', timings: ['local-ci', 'pr-ci'], command: 'true', anchor: 'README.md' },
      { id: 'hygiene', slot: 'hygiene', pillar: 'lint', timings: ['pre-commit', 'local-ci', 'pr-ci'], command: 'true', anchor: 'README.md' },
      { id: 'architecture', slot: 'architecture', pillar: 'architecture', timings: ['local-ci', 'pr-ci'], command: 'true', anchor: 'README.md' },
      { id: 'test', slot: 'test', pillar: 'test', timings: ['local-ci', 'pr-ci', 'merge-queue'], command: 'true', anchor: 'README.md' },
    ],
    extraGates: [],
    ciBindings: [],
    waivers: [],
    ...overrides,
  };
}

async function runCases(fixture) {
  const { root, main, target, sibling } = fixture;
  const home = path.join(root, 'home');
  const bare = path.join(root, 'remote.git');
  const readonlyTree = path.join(root, 'readonly');
  const statePath = path.join(root, 'registry.sqlite');
  await mkdir(home, { recursive: true });
  await mkdir(bare, { recursive: true });
  await smokeGit(bare, ['init', '--bare', '--quiet']);
  await smokeGit(main, ['remote', 'add', 'origin', 'https://github.com/' + fixtureRepository + '.git']);
  await smokeGit(main, ['remote', 'add', 'local-bare', bare]);
  await smokeGit(main, ['worktree', 'add', '--quiet', '-b', 'readonly-acceptance', readonlyTree]);

  const registration = { state: 'active', profile: { repository: fixtureRepository, baseBranch: 'main' } };
  const store = openProjectStore(statePath);
  try {
    store.put(registration);
    store.putCodeGovernanceBinding({
      repository: fixtureRepository,
      template: 'generic-repo@1',
      traits: [],
      tier: 'standard',
      protectedPaths: ['docs/code-governance.json'],
    }, { operationKey: 'smoke-bind-1', actorScope: 'smoke', boundBy: 'smoke' });
  } finally {
    store.close();
  }

  const baseSha = await smokeGit(target, ['rev-parse', 'HEAD']);
  const targetGitDir = await smokeGit(target, ['rev-parse', '--absolute-git-dir']);
  const readonlyGitDir = await smokeGit(readonlyTree, ['rev-parse', '--absolute-git-dir']);
  const claims = await openWriterClaims(main);
  try {
    const claim = {
      repository: fixtureRepository,
      gitDir: targetGitDir,
      workspaceIdentity: 'wt2:target',
      workflowId,
      sliceId: 'delivery',
      operationId: 'smoke-target',
      scopeDigest: 'a'.repeat(64),
      binding: {
        role: 'delivery',
        baseSha,
        pathPolicy: bindWorktreeScope(fixtureRepository, workflowId),
      },
    };
    claims.acquire(claim);
    claims.beginLaunch(claim);
    claims.confirmLaunch(claim, 'smoke-session');
  } finally {
    claims.close();
  }

  // Register readonly acceptance marker in writer-claims.sqlite.
  const claimsDb = new DatabaseSync(path.join(main, '.git', 'xieshu-v2', 'writer-claims.sqlite'));
  try {
    claimsDb.exec('CREATE TABLE IF NOT EXISTS readonly_workspaces (git_dir_key TEXT PRIMARY KEY, binding_id TEXT NOT NULL) STRICT');
    const roKey = createHash('sha256').update(realpathSync.native(readonlyGitDir)).digest('hex');
    claimsDb.prepare('INSERT INTO readonly_workspaces VALUES (?, ?)').run(roKey, 'smoke-readonly');
  } finally {
    claimsDb.close();
  }

  // Install L1 project git hooks into the isolated fixture repo.
  const repos = [{
    id: 'repo-smoke',
    kind: 'git',
    path: main,
    gitRemoteIdentity: { canonicalKey: 'github.com/' + fixtureRepository, remoteName: 'origin' },
  }];
  const run = async (program, args, cwd) => {
    if (program === 'git') return (await exec('git', args, { cwd, env: smokeGitEnv() })).stdout;
    return JSON.stringify({ ok: true, result: { repos } });
  };
  const installed = await projectGitHooks('install', registration, { run, filename: statePath });
  if (installed.status !== 'pass') {
    throw new Error('安装隔离夹具 L1 钩子失败：' + installed.reason);
  }

  const env = { ...smokeGitEnv(), HOME: home, XIESHU_PROJECT_STATE: statePath };
  const pretool = (cwd, tool_name, tool_input) => runPreToolGuardHook({
    agent: 'claude',
    filename: statePath,
    home,
    env,
    cwd,
    stdinText: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name, tool_input }),
  });

  // Case 1: PreToolUse blocks file edit tool directly modifying docs/code-governance.json in managed worktree
  const writeBlocked = pretool(target, 'Write', { file_path: path.join(target, 'docs/code-governance.json'), content: '{}' });
  // Case 2: PreToolUse blocks Shell redirect directly modifying docs/code-governance.json in managed worktree
  const redirectBlocked = pretool(target, 'Bash', { command: "echo '{}' > docs/code-governance.json" });
  // Case 3: PreToolUse allows main tree and unmanaged sibling worktree
  const mainAllowed = pretool(main, 'Write', { file_path: path.join(main, 'docs/code-governance.json'), content: '{}' });
  const siblingAllowed = pretool(sibling, 'Bash', { command: "echo '{}' > docs/code-governance.json" });

  // Case 4 & 5: CLI apply-manifest rejects tier downgrade and unapproved waiver
  const readStore = openProjectStore(statePath, { readOnly: true });
  let downgradeResult;
  let unapprovedWaiverResult;
  try {
    downgradeResult = applyCodeGovernanceManifest({
      cwd: target,
      store: readStore,
      repository: fixtureRepository,
      draft: validFixtureManifest({ tier: 'observe' }),
    });
    unapprovedWaiverResult = applyCodeGovernanceManifest({
      cwd: target,
      store: readStore,
      repository: fixtureRepository,
      draft: validFixtureManifest({
        waivers: [{
          id: 'w-unapproved-1',
          repository: fixtureRepository,
          gateId: 'typecheck',
          reason: 'smoke unapproved waiver',
          expiresAt: '2099-01-01T00:00:00Z',
        }],
      }),
    });
  } finally {
    readStore.close();
  }

  // Case 6: Slim L1 pre-commit hook allows ordinary commit with trailing whitespace in managed tree
  await mkdir(path.join(target, 'src'), { recursive: true });
  await writeFile(path.join(target, 'src/trailing.mjs'), 'export const value = 1;   \n');
  const stageTrailing = spawnSync('git', ['add', '--', 'src/trailing.mjs'], { cwd: target, env, encoding: 'utf8' });
  if (stageTrailing.status !== 0) throw new Error('暂存含尾随空格文件失败：' + stageTrailing.stderr);
  const commitTrailing = spawnSync('git', ['commit', '-m', 'allow trailing whitespace'], { cwd: target, env, encoding: 'utf8' });

  // Case 7: L1 pre-push still blocks direct push, and readonly acceptance tree still blocks commit
  const pushBlocked = spawnSync('git', ['push', 'local-bare', 'HEAD:refs/heads/smoke-push'], { cwd: target, env, encoding: 'utf8' });
  await writeFile(path.join(readonlyTree, 'ro.txt'), 'attempt\n');
  spawnSync('git', ['add', '--', 'ro.txt'], { cwd: readonlyTree, env, encoding: 'utf8' });
  const roCommitBlocked = spawnSync('git', ['commit', '-m', 'readonly commit'], { cwd: readonlyTree, env, encoding: 'utf8' });

  return [
    caseResult(
      'PreToolUse 拦截文件编辑工具直改 docs/code-governance.json',
      'hit',
      writeBlocked.action === 'deny' && /xieshu governance/.test(writeBlocked.reason ?? ''),
      JSON.stringify(writeBlocked),
    ),
    caseResult(
      'PreToolUse 拦截 Shell 重定向直改 docs/code-governance.json',
      'hit',
      redirectBlocked.action === 'deny' && /xieshu governance/.test(redirectBlocked.reason ?? ''),
      JSON.stringify(redirectBlocked),
    ),
    caseResult(
      'PreToolUse 放行主树与非受管工作树修改 docs/code-governance.json',
      'miss',
      mainAllowed.action === 'pass' && siblingAllowed.action === 'pass',
      JSON.stringify({ main: mainAllowed, sibling: siblingAllowed }),
    ),
    caseResult(
      'CLI 拒绝私降档位（standard -> observe）',
      'hit',
      downgradeResult.ok === false && downgradeResult.written === false
        && downgradeResult.violations.some(v => v.code === 'binding-mismatch'),
      JSON.stringify(downgradeResult.violations),
    ),
    caseResult(
      'CLI 拒绝写入未批准豁免',
      'hit',
      unapprovedWaiverResult.ok === false && unapprovedWaiverResult.written === false
        && unapprovedWaiverResult.violations.some(v => v.code === 'unapproved-waiver'),
      JSON.stringify(unapprovedWaiverResult.violations),
    ),
    caseResult(
      '精简 L1 钩子放行受管任务树含行尾空格的普通代码提交',
      'miss',
      commitTrailing.status === 0,
      (commitTrailing.stdout + commitTrailing.stderr).trim(),
    ),
    caseResult(
      'L1 钩子继续阻断直接 git push 与只读验收树提交',
      'hit',
      pushBlocked.status === 1 && /block-direct-push/.test(pushBlocked.stderr)
        && roCommitBlocked.status === 1 && /只读验收工作树禁止提交与推送/.test(roCommitBlocked.stderr),
      JSON.stringify({ push: pushBlocked.stderr.trim(), readonly: roCommitBlocked.stderr.trim() }),
    ),
  ];
}

async function smoke() {
  let fixture;
  try {
    fixture = await smokeFixture();
    const cases = await runCases(fixture);
    return {
      verdict: cases.every(item => item.outcome === 'as-expected') ? 'passed' : 'failed',
      scope,
      checkedAt: new Date().toISOString(),
      cases,
      cleanup: '已删除临时夹具',
    };
  } catch (error) {
    return {
      verdict: 'error',
      scope,
      checkedAt: new Date().toISOString(),
      cases: [probeFailure('代码治理隔离冒烟夹具', 'hit', error)],
      cleanup: '临时夹具由 finally 清理',
    };
  } finally {
    if (fixture) await rm(fixture.root, { recursive: true, force: true });
  }
}

export default defineGate({
  id: 'code-governance',
  name: 'Code Governance · 代码治理护栏',
  purpose: '验证受管工作树 PreToolUse 拦截直改 docs/code-governance.json、CLI 拒绝降档与未批豁免及精简 L1 Git 钩子行为。',
  timings: [{
    at: 'commit',
    effect: '拦截受管写工作树直接修改 docs/code-governance.json 与违规清单写入；放行行尾空白提交并阻断直推与只读树提交',
    records: 'PreToolUse 护栏拒绝回执、控制端 registry.sqlite 与项目级 Git 钩子输出',
  }],
  health,
  smoke,
});
