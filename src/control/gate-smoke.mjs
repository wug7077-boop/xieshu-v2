import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDigest } from '../domain/project.mjs';
import { smokeGit, smokeGitEnv } from './precommit-smoke.mjs';

const probe = fileURLToPath(new URL('./gate-publication-probe.mjs', import.meta.url));
const transport = new URL('./gate-smoke-transport.mjs', import.meta.url).href;

/** 判断 hook 是否真的按预期阻断一次提交，并核对 HEAD 与暂存树均未改变。 */
export async function attemptCommit(target, name, contents, diagnostic) {
  const before = await smokeGit(target, ['rev-parse', 'HEAD']);
  const index = await smokeGit(target, ['write-tree']);
  await writeFile(path.join(target, name), contents);
  await smokeGit(target, ['add', '--', name]);
  let error;
  try { await smokeGit(target, ['commit', '-m', 'gate smoke: ' + name]); }
  catch (caught) { error = caught; }
  const blocked = Boolean(error) && diagnostic.test(error.message);
  if (error && !blocked) throw error;
  // 被拒绝的问题继续留在暂存区会污染后续用例；只重置本用例文件。
  if (blocked) await smokeGit(target, ['reset', '-q', '--', name]);
  const after = await smokeGit(target, ['rev-parse', 'HEAD']);
  if (!error && after === before) throw new Error('Git 未生成预期的提交');
  const unchanged = after === before &&
    await smokeGit(target, ['write-tree']) === index;
  return {blocked, unchanged, detail: error?.message ?? '提交成功'};
}

export function caseResult(caseName, expected, passed, detail) {
  return {
    case: caseName, expected, actual: passed ? expected : ({hit: 'miss', miss: 'hit', warn: 'unknown'})[expected],
    outcome: passed ? 'as-expected' : 'unexpected', detail,
  };
}

export function probeFailure(caseName, expected, error) {
  return {case: caseName, expected, actual: 'unknown', outcome: 'probe-failed', detail: error.message};
}

/** 只含 git、gh、orca 三个替身脚本的目录；探针把它放在 PATH 最前，其余命令仍来自真实 PATH。 */
export async function standInDirectory() {
  const bin = await mkdtemp(path.join(await realpath(tmpdir()), 'xieshu-gate-transport-'));
  for (const name of ['git', 'gh', 'orca']) {
    await writeFile(path.join(bin, name), '#!/usr/bin/env node\nimport(' + JSON.stringify(transport) + ');\n', {mode: 0o700});
  }
  return bin;
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, {cwd, env: smokeGitEnv(), encoding: 'utf8'});
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || String(result.error)).trim());
  return result.stdout.trim();
}

/** 生产形态的候选仓库：origin 指向 GitHub 地址，基线已在本地裸仓，工单分支上有一个新候选。
 * clean 为真时候选改白名单内的 README.md，并新增 extra 列出的普通文件；否则改动敏感的 workflow 文件。 */
export async function publicationFixture(directory, policy, clean, reverted = false, extra = []) {
  await mkdir(directory, {recursive: true});
  const field = path.join(directory, 'field');
  const remote = path.join(directory, 'remote.git');
  const ledger = path.join(directory, 'ledger.jsonl');
  const url = `https://github.com/${policy.repository}.git`;
  const branch = 'xieshu/' + policy.taskId;
  const issue = Number(/^issue-(\d+)-/.exec(policy.taskId)[1]);
  const profile = {repository: policy.repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks',
    allowedPaths: ['README.md']};
  git(directory, 'init', '--bare', '--template=', '--initial-branch=main', remote);
  git(directory, 'init', '--template=', '-b', 'main', field);
  git(field, 'config', 'user.name', 'Gate Smoke');
  git(field, 'config', 'user.email', 'gate@example.invalid');
  await writeFile(path.join(field, 'README.md'), 'baseline\n');
  git(field, 'add', '--', 'README.md');
  git(field, 'commit', '-m', 'baseline');
  git(field, 'remote', 'add', 'origin', url);
  git(field, 'checkout', '-b', branch);
  git(field, 'push', remote, 'refs/heads/main:refs/heads/main');
  const changed = clean ? 'README.md' : '.github/workflows/extra.yml';
  if (clean) await writeFile(path.join(field, changed), 'candidate\n');
  else {
    await mkdir(path.dirname(path.join(field, changed)), {recursive: true});
    await writeFile(path.join(field, changed), 'name: extra\n');
  }
  for (const name of extra) {
    await mkdir(path.dirname(path.join(field, name)), {recursive: true});
    await writeFile(path.join(field, name), 'candidate\n');
  }
  git(field, 'add', '--', changed, ...extra);
  git(field, 'commit', '-m', clean ? 'clean candidate' : 'sensitive candidate');
  if (reverted) {
    git(field, 'rm', '--', changed);
    await writeFile(path.join(field, 'README.md'), 'candidate\n');
    git(field, 'add', '--', 'README.md');
    git(field, 'commit', '-m', 'restore sensitive path');
  }
  return {field, remote, ledger, url, branch, profile, sha: git(field, 'rev-parse', 'HEAD'),
    input: {repository: policy.repository, baseBranch: 'main', branch, workflowId: policy.taskId,
      workspaceIdentity: 'wt2:gate-fixture', issue, pathPolicyDigest: policy.digest,
      ...(policy.mode && {pathMode: policy.mode}), profileDigest: projectDigest(profile)}};
}

/** 在独立进程中用替身环境调用生产发布入口；台账记录替身看到的每次外部调用。 */
export function publicationProbe(policy, prepared, bin) {
  if (!bin) throw new Error('发布探针需要替身目录，不能直接使用真实 Git、GitHub 或 Orca');
  const result = spawnSync(process.execPath, [probe, JSON.stringify([prepared.input, prepared.sha])], {
    encoding: 'utf8',
    env: {
      // 探针不继承控制端、交付活动与凭据的环境变量，也不读取用户的 Git 全局配置。
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(XIESHU_|PILOT_|GIT_|ORCA_|GH_|GITHUB_)/.test(key))),
      PATH: bin + ':' + process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GATE_SMOKE_LEDGER: prepared.ledger, GATE_SMOKE_URL: prepared.url, GATE_SMOKE_REMOTE: prepared.remote,
      GATE_SMOKE_REPOSITORY: policy.repository, GATE_SMOKE_ISSUE: String(prepared.input.issue),
      GATE_SMOKE_PATH: process.env.PATH, ORCA_CLI_COMMAND: 'orca',
      XIESHU_PROJECT_SNAPSHOT: JSON.stringify(prepared.profile),
      XIESHU_MANAGED_PROJECT: JSON.stringify({pathPolicy: policy}),
      PILOT_WORKFLOW_ID: policy.taskId, PILOT_WORKSPACE_ID: prepared.input.workspaceIdentity,
      PILOT_BRANCH: prepared.branch, PILOT_WORKTREE: prepared.field,
    },
  });
  if (result.status !== 0) throw new Error(result.stderr || '发布探针未能启动');
  return JSON.parse(result.stdout);
}

export async function readLedger(filename) {
  return (await readFile(filename, 'utf8')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row));
}
