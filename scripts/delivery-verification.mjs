import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const continuation = 'test/integration/issue-continuation.mjs';
const readOnly = 'test/integration/read-only-acceptance.mjs';
const deliveryCore = 'test/integration/delivery-core-v2.mjs';
const entrypoints = 'test/integration/delivery-entrypoints.mjs';
const suites = new Set([readOnly, continuation, deliveryCore, entrypoints]);

export function selectIntegration(event, attempt, files) {
  const full = reason => ({ mode: 'full', reason, suites: ['npm run test:integration'] });
  if (event === 'merge_group') return full('合并队列组合版本');
  if (attempt > 1) return full('重新执行 PR 验证');
  if (!files.length) return full('没有可用于选择测试的路径');
  const selected = new Set();
  for (const file of files) {
    if (file === 'README.md' || /^docs\/(?:explanation|history|other|reference)\/.*\.md$/.test(file)) continue;
    if (suites.has(file)) selected.add(file);
    else if (file === 'test/integration/delivery-core-v2-recovery.mjs') selected.add(deliveryCore);
    else if (file === 'test/integration/issue-intake-transport.mjs') {
      selected.add(readOnly);
      selected.add(entrypoints);
    } else if (file === 'test/integration/issue-intake.mjs') selected.add(entrypoints);
    else if (/^src\/(control|domain)\/issue-continuation(?:-.*)?\.mjs$/.test(file)) {
      selected.add(continuation);
      selected.add(deliveryCore);
      selected.add(readOnly);
    } else return full('包含共享代码、配置或未映射的变更');
  }
  if (selected.size) return { mode: 'selected', reason: '变更命中集成用例', suites: [...selected].sort() };
  return { mode: 'docs', reason: '仅说明文档，基础检查已覆盖本轮必跑项', suites: [] };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();

const hex = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

function gitAuthArgs(env) {
  if (!env.GITHUB_TOKEN) return [];
  const server = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const auth = Buffer.from(`x-access-token:${env.GITHUB_TOKEN}`, 'utf8').toString('base64');
  return ['-c', `http.${server}/.extraheader=AUTHORIZATION: basic ${auth}`];
}

export function prepareRerunMerge(env) {
  const event = env.GITHUB_EVENT_NAME;
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (event !== 'pull_request' || !Number.isSafeInteger(attempt) || attempt <= 1) {
    throw new Error('仅在 pull_request 重测（run_attempt > 1）时执行本地合并');
  }
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const baseRef = payload.pull_request?.base?.ref;
  const headSha = payload.pull_request?.head?.sha;
  if (typeof baseRef !== 'string' || !baseRef.length || !hex(headSha)) {
    throw new Error('缺少重测所需的目标分支或候选 SHA');
  }
  git('check-ref-format', 'refs/heads/' + baseRef);
  const authArgs = gitAuthArgs(env);
  git(...authArgs, 'fetch', '--no-tags', 'origin', 'refs/heads/' + baseRef);
  const baseSha = git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
  git(...authArgs, 'fetch', '--no-tags', 'origin', headSha);
  git('rev-parse', '--verify', headSha + '^{commit}');
  git('checkout', '--detach', baseSha);
  git('-c', 'user.name=xieshu-ci', '-c', 'user.email=xieshu-ci@users.noreply.github.com',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null',
    'merge', '--no-ff', '--no-edit', '-m', 'Xieshu rerun verification merge', headSha);
  const testedSha = git('rev-parse', 'HEAD');
  const parents = git('show', '-s', '--format=%P', testedSha).split(' ');
  if (parents.length !== 2 || parents[0] !== baseSha || parents[1] !== headSha) {
    throw new Error('重测本地合并结果与最新目标分支或批准的候选版本不符');
  }
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `base=${baseSha}\ncommit=${testedSha}\n`);
  }
  return { baseSha, headSha, testedSha };
}

function verificationInput(event, payload, eventSha, testedSha, attempt, mergedBaseSha = '') {
  let headSha, baseSha;
  if (event === 'pull_request') {
    headSha = payload.pull_request?.head?.sha;
    baseSha = payload.pull_request?.base?.sha;
  } else if (event === 'merge_group') {
    headSha = payload.merge_group?.head_sha;
    baseSha = payload.merge_group?.base_sha;
  } else throw new Error('不支持的验证事件 ' + event);
  if (![headSha, baseSha, eventSha, testedSha].every(hex)) {
    throw new Error('缺少验证所需的完整 SHA');
  }
  const freshPull = event === 'pull_request' && attempt > 1;
  if (git('rev-parse', 'HEAD') !== testedSha || (!freshPull && testedSha !== eventSha)) {
    throw new Error('实际检出的提交与指定验证版本不符');
  }
  if (event === 'pull_request') {
    const parents = git('show', '-s', '--format=%P', testedSha).split(' ');
    if (parents.length !== 2 || parents[1] !== headSha || (!freshPull && parents[0] !== baseSha)) {
      throw new Error('PR 合并快照与目标分支或批准的候选版本不符');
    }
    if (freshPull && mergedBaseSha) {
      if (!hex(mergedBaseSha) || parents[0] !== mergedBaseSha) {
        throw new Error('PR 重测合并快照与最新目标分支不符');
      }
    }
    // A rerun merges the pinned candidate onto the latest remote target branch in the runner.
    baseSha = parents[0];
  } else {
    if (headSha !== testedSha) throw new Error('合并队列版本与检出不符');
    git('merge-base', '--is-ancestor', baseSha, testedSha);
  }
  return { headSha, baseSha, testedSha };
}

function run(command, args, env) {
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' ' + args.join(' ') + ' 执行失败：' + (result.status ?? result.signal));
}

function verify(env) {
  const event = env.GITHUB_EVENT_NAME;
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !/^\d+$/.test(env.GITHUB_RUN_ID ?? '')) throw new Error('缺少 Actions 运行标识');
  const versions = verificationInput(event, payload, env.GITHUB_SHA, env.CHECKED_OUT_SHA, attempt, env.MERGED_BASE_SHA);
  // Treat renames as delete + add, so moving product code under docs cannot mask its original path.
  const files = git('diff', '--no-renames', '--name-only', '-z', versions.baseSha, versions.testedSha).split('\0').filter(Boolean);
  const selection = selectIntegration(event, attempt, files);
  const receipt = { repository: env.GITHUB_REPOSITORY, event, runId: env.GITHUB_RUN_ID, attempt, ...versions, ...selection };
  appendFileSync(env.GITHUB_STEP_SUMMARY,
    `### 交付验证\n\n候选 \`${versions.headSha}\`，目标 \`${versions.baseSha}\`，实际检出 \`${versions.testedSha}\`。\n\n${selection.reason}。集成用例：${selection.suites.join('、') || '本次不适用'}。\n`);
  if (selection.suites.length) {
    run('npm', ['run', 'experiment:setup'], env);
    const cli = path.join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'experiment-tools', 'temporal');
    const testEnv = { ...env, TEMPORAL_CLI: cli };
    if (selection.mode === 'full') run('npm', ['run', 'test:integration'], testEnv);
    else for (const file of selection.suites) run(process.execPath, [file], testEnv);
  }
  writeFileSync(path.join(env.RUNNER_TEMP, 'delivery-verification.json'), JSON.stringify({
    ...receipt, status: 'passed', basicChecks: ['npm run check:architecture', 'npm test'],
  }, null, 2) + '\n');
  const name = ['delivery-verification', receipt.runId, attempt, versions.headSha, versions.baseSha, versions.testedSha].join('-');
  appendFileSync(env.GITHUB_OUTPUT, 'artifact=' + name + '\n');
  appendFileSync(env.GITHUB_STEP_SUMMARY, '\n本轮所选检查全部通过。\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === 'prepare') prepareRerunMerge(process.env);
  else if (process.argv[2] === undefined) verify(process.env);
  else throw new Error('不支持的验证子命令 ' + process.argv[2]);
}
