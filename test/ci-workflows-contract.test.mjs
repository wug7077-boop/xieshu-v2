import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { slicePrScenarios } from '@xieshu-v2/experiment-trace';
import { selectIntegration } from '../scripts/delivery-verification.mjs';
import { DEFAULT_SUITES } from '../scripts/run-integration.mjs';
import { issueCard } from '../src/domain/issue-card.mjs';
import { readCandidateCheck } from '../src/github/candidate-check.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const readText = rel => readFile(path.join(repoRoot, rel), 'utf8');
const readYaml = async rel => YAML.parse(await readText(rel));

async function walkFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...(await walkFiles(full)));
    else if (entry.isFile()) results.push(full);
  }
  return results.sort();
}

function assertNoUntrustedRunInterpolation(workflow, file) {
  const untrusted = /\$\{\{\s*(github\.event\.|github\.head_ref|github\.ref_name)/;
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    for (const [index, step] of (job.steps ?? []).entries()) {
      if (typeof step.run !== 'string') continue;
      assert.doesNotMatch(
        step.run,
        untrusted,
        `${file} job=${jobId} step#${index + 1} (${step.name ?? step.id ?? 'unnamed'}) 不得在 run 中直接插值不可信上下文`,
      );
    }
  }
}

test('回执 Artifact 命名在生成端与 readCandidateCheck 消费端保持端到端一致并拒绝伪造段', async () => {
  const deliveryScript = await readText('scripts/delivery-verification.mjs');
  const lifecycleSource = await readText('src/control/project-lifecycle.mjs');

  assert.match(deliveryScript, /delivery-verification/);
  assert.match(
    lifecycleSource,
    /artifact=delivery-verification-\$GITHUB_RUN_ID-\$GITHUB_RUN_ATTEMPT-\$HEAD_SHA-\$BASE_SHA-\$TESTED_SHA/,
  );

  const runId = 778899;
  const attempt = 2;
  const headSha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const testedSha = 'c'.repeat(40);
  const generatedName = ['delivery-verification', runId, attempt, headSha, baseSha, testedSha].join('-');
  const forgedName = `${generatedName}-extra`;

  const makeRequest = artifacts => async (_repo, endpoint) => {
    if (endpoint.startsWith('actions/workflows/check.yml/runs?')) {
      return {
        workflow_runs: [{
          id: runId, workflow_id: 101, name: 'Xieshu v2 checks', run_attempt: attempt,
          status: 'completed', conclusion: 'success', head_sha: headSha, head_branch: 'feat/test',
          head_repository: { full_name: 'wug7077-boop/xieshu-v2' }, event: 'pull_request',
          html_url: `https://github.com/wug7077-boop/xieshu-v2/actions/runs/${runId}`,
          pull_requests: [{
            number: 12,
            head: { ref: 'feat/test', sha: headSha },
            base: { ref: 'main', sha: baseSha, repo: { full_name: 'wug7077-boop/xieshu-v2' } },
          }],
        }],
      };
    }
    if (endpoint === `actions/runs/${runId}/attempts/${attempt}/jobs`) {
      return { jobs: [{ name: 'delivery-checks', head_sha: headSha, status: 'completed', conclusion: 'success' }] };
    }
    if (endpoint === 'pulls/12') {
      return {
        number: 12,
        head: { ref: 'feat/test', sha: headSha, repo: { full_name: 'wug7077-boop/xieshu-v2' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'wug7077-boop/xieshu-v2' } },
      };
    }
    if (endpoint === `actions/runs/${runId}/artifacts`) {
      return { total_count: artifacts.length, artifacts };
    }
    if (endpoint === `commits/${testedSha}`) {
      return { sha: testedSha, parents: [{ sha: baseSha }, { sha: headSha }] };
    }
    throw new Error(`未预期的 API 请求：${endpoint}`);
  };

  const target = {
    repository: 'wug7077-boop/xieshu-v2', branch: 'feat/test', base: 'main',
    workflow: 'check.yml', jobName: 'delivery-checks', pr: 12, sha: headSha,
  };

  const accepted = await readCandidateCheck(
    target, {}, makeRequest([{ name: generatedName, expired: false }]),
    { requireVerification: true, runId, expectedAttempt: attempt, frozenBaseSha: baseSha },
  );
  assert.equal(accepted.status, 'passed');
  assert.equal(accepted.verification?.baseSha, baseSha);
  assert.equal(accepted.verification?.testedSha, testedSha);

  const rejected = await readCandidateCheck(
    target, {}, makeRequest([{ name: forgedName, expired: false }]),
    { requireVerification: true, runId, expectedAttempt: attempt, frozenBaseSha: baseSha },
  );
  assert.equal(rejected.status, 'stale');
});

test('check.yml、experiment.yml 与 experiment-archive.yml 的权限、凭据与安全护栏保持对齐', async () => {
  const checkYml = await readYaml('.github/workflows/check.yml');
  const experimentYml = await readYaml('.github/workflows/experiment.yml');
  const archiveYml = await readYaml('.github/workflows/experiment-archive.yml');
  const productProfile = JSON.parse(await readText('profiles/product.json'));

  assert.deepEqual(Object.keys(checkYml.on).sort(), ['merge_group', 'pull_request']);
  assert.deepEqual(checkYml.permissions, { contents: 'read' });
  assert.deepEqual(experimentYml.permissions, { contents: 'read' });
  assert.deepEqual(archiveYml.permissions, { contents: 'read' });
  assertNoUntrustedRunInterpolation(checkYml, '.github/workflows/check.yml');
  assertNoUntrustedRunInterpolation(experimentYml, '.github/workflows/experiment.yml');
  assertNoUntrustedRunInterpolation(archiveYml, '.github/workflows/experiment-archive.yml');

  assert.equal(productProfile.workflow, 'check.yml');
  assert.ok(Object.hasOwn(checkYml.jobs, productProfile.job));

  // check.yml 每个使用 actions/checkout 的 job 必须关闭 persist-credentials。
  for (const [jobId, job] of Object.entries(checkYml.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith('actions/checkout@')) {
        assert.equal(step.with?.['persist-credentials'], false, `check.yml job=${jobId} 须关闭 persist-credentials`);
      }
    }
  }
  const uploadStep = checkYml.jobs[productProfile.job].steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(uploadStep?.with?.['if-no-files-found'], 'error');
  assert.equal(uploadStep?.with?.name, '${{ steps.finalize.outputs.artifact }}');

  // selectIntegration 与 scripts/run-integration.mjs DEFAULT_SUITES 完整对齐。
  const selectedAll = selectIntegration('pull_request', 1, DEFAULT_SUITES);
  assert.equal(selectedAll.mode, 'selected');
  assert.deepEqual([...selectedAll.suites].sort(), [...DEFAULT_SUITES].sort());

  // experiment.yml 与 experiment-archive.yml 命名与同仓同源守卫对齐。
  const expUpload = experimentYml.jobs.experiment.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(expUpload?.with?.name, 'iteration-${{ github.run_id }}-${{ github.run_attempt }}');
  assert.equal(expUpload?.if, 'always()');
  const archiveJob = archiveYml.jobs.archive;
  assert.deepEqual(archiveYml.on.workflow_run.workflows, [experimentYml.name]);
  assert.match(archiveJob.if, /head_repository\.full_name == github\.repository/);
  assert.match(archiveJob.if, /path == '\.github\/workflows\/experiment\.yml'/);
  const archiveRuns = archiveJob.steps.map(step => step.run ?? '').join('\n');
  assert.match(archiveRuns, /artifact_name="iteration-\$\{UPSTREAM_RUN_ID\}-\$\{UPSTREAM_ATTEMPT\}"/);
  assert.match(archiveRuns, /67108864/);
  assert.match(archiveRuns, /stat\.S_ISLNK/);
});

test('ISSUE_TEMPLATE、product-flows 场景与 test/fixtures JSON 夹具保持同步合法', async () => {
  const template = await readText('.github/ISSUE_TEMPLATE/delivery.md');
  const governanceSource = await readText('src/domain/document-governance.mjs');
  for (const heading of [
    '## Problem Statement', '## Solution', '## User Stories',
    '## Implementation Decisions', '## Testing Decisions', '## Out of Scope',
  ]) {
    assert.ok(template.includes(heading), `delivery.md 缺少节标题 ${heading}`);
    assert.ok(governanceSource.includes(heading), `document-governance.mjs 缺少节标题 ${heading}`);
  }
  const filled = template
    .replace(/^---[\s\S]*?---\n+/, '')
    .replace('<!-- 要解决什么问题？ -->', '验证工单模板字段可被领域准入规则解析。')
    .replace('<!-- 预期的解决方案。独立方案可另加 Design Document 段，贴本仓文件的完整提交永久链接。 -->', '复用现有准入解析器。')
    .replace('<!-- 谁会使用，完成后得到什么？ -->', '交付操作员获得一致的工单结构。')
    .replace('<!-- 说明实施范围、模块和已定约束。 -->', '仅限契约校验。')
    .replace('<!-- 给出可判定的验收条件。切片使用 AC1、AC2 等编号。 -->', '- AC1: 解析出非空验收条件')
    .replace('<!-- 记录本次范围边界。 -->', '- 不改动任何外部工作流');
  const card = issueCard('wug7077-boop/xieshu-v2', 999, { title: '模板契约验证', body: filled });
  assert.equal(typeof card.acceptanceItems?.AC1, 'string');
  assert.ok(card.excluded?.includes('不改动任何外部工作流'));

  const metadata = JSON.parse(await readText('docs/reference/product-flows.json'));
  const experimentSource = await readText('bin/experiment.mjs');
  const constStrings = new Map(
    [...experimentSource.matchAll(/^const\s+(\w+)\s*=\s*'([^']+)';/gm)].map(([, name, value]) => [name, value]),
  );
  const casesMatch = /^const\s+cases\s*=\s*\[([^\]]+)\];/m.exec(experimentSource);
  assert.ok(casesMatch);
  const experimentIds = [];
  for (const token of casesMatch[1].split(',').map(item => item.trim()).filter(Boolean)) {
    if (token.startsWith("'") && token.endsWith("'")) experimentIds.push(token.slice(1, -1));
    else if (token === '...Object.keys(slicePrScenarios)') experimentIds.push(...Object.keys(slicePrScenarios));
    else if (constStrings.has(token)) experimentIds.push(constStrings.get(token));
    else assert.fail(`bin/experiment.mjs cases 含未知条目：${token}`);
  }
  assert.deepEqual([...experimentIds].sort(), Object.keys(metadata.scenarios ?? {}).sort());
  for (const [, rel] of experimentSource.matchAll(/'(test\/integration\/[^']+)'/g)) {
    assert.equal(existsSync(path.join(repoRoot, rel)), true, `缺少集成文件：${rel}`);
  }

  for (const abs of await walkFiles(path.join(repoRoot, 'test/fixtures'))) {
    if (!abs.endsWith('.json')) continue;
    const parsed = JSON.parse(await readFile(abs, 'utf8'));
    assert.ok(parsed && typeof parsed === 'object', `${path.relative(repoRoot, abs)} 应为合法 JSON 对象`);
  }
});

test('baseline-4449faf Hook 冒烟采样可在当前项目配置体系下直接运行通过', async () => {
  const { stdout } = await exec(
    process.execPath,
    ['scripts/baseline-4449faf.mjs', '--smoke', '--hooks-only', '--allow-dirty'],
    { cwd: repoRoot, timeout: 60_000 },
  );
  const report = JSON.parse(stdout);
  assert.equal(report.formatVersion, 1);
  assert.deepEqual(Object.keys(report.hooks.uncontended), [
    'stop-guard-hook', 'pretool-guard-hook', 'git-hook-check', 'clarification-hook',
  ]);
});
