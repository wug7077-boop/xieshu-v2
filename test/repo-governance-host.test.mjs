import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { deflateRawSync } from 'node:zlib';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as repoGovernance from '@xieshu-v2/repo-governance';
import { governanceFlow } from '../src/control/governance-flow.mjs';
import { collectRepoSnapshot, codeGovernanceControl } from '../src/control/code-governance.mjs';
import {
  createCodeGovernanceReportCache,
  extractGateReportFromZip,
} from '../src/control/code-governance-cache.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { smokeGitEnv } from '../src/control/gate-smoke.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { launchGovernanceOrcaSession, repoGovernanceDetail, repoGovernanceOverview } from '../src/control/repo-governance.mjs';
import { buildGovernanceIssueDraft } from '../packages/repo-governance/src/issue-draft.mjs';
import { issueCard } from '../src/domain/issue-card.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const mount = '/xieshu/repo-governance/';

/** 构建单文件标准 ZIP Buffer（供 gate-report.json Artifact 解压单测使用）。 */
function makeSingleFileZip(fileName, contentBuffer) {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const compressed = deflateRawSync(contentBuffer);
  // Minimal CRC32
  let crc = 0xffffffff;
  for (const byte of contentBuffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(contentBuffer.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);

  const cdOffset = local.length + compressed.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(compressed.length, 20);
  cd.writeUInt32LE(contentBuffer.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt32LE(0, 42); // local offset
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, compressed, cd, eocd]);
}

function createManagedRepoFixture(rootDir, repository, {
  withManifest = true,
  withWorkflow = true,
  withConflictHooks = false,
  tier = 'standard',
} = {}) {
  const repoDir = path.join(rootDir, repository.replace('/', '__'));
  mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
  mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  mkdirSync(path.join(repoDir, '.github', 'workflows'), { recursive: true });
  mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  writeFileSync(path.join(repoDir, 'README.md'), `# ${repository}\n`);
  writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
    name: repository.split('/')[1],
    version: '1.0.0',
    private: true,
    scripts: {
      typecheck: 'node scripts/check-types.mjs',
      hygiene: 'node scripts/check-hygiene.mjs',
      'check:architecture': 'node scripts/check-arch.mjs',
      'check:custom-extra': 'node scripts/check-extra.mjs',
      test: 'node --test test/sample.test.mjs',
    },
  }, null, 2) + '\n');
  writeFileSync(path.join(repoDir, 'scripts/check-types.mjs'), 'console.log("ok");\n');
  writeFileSync(path.join(repoDir, 'scripts/check-hygiene.mjs'), 'console.log("ok");\n');
  writeFileSync(path.join(repoDir, 'scripts/check-arch.mjs'), 'console.log("ok");\n');
  writeFileSync(path.join(repoDir, 'scripts/check-extra.mjs'), 'console.log("extra ok");\n');
  writeFileSync(path.join(repoDir, 'test/sample.test.mjs'), 'import test from "node:test"; test("ok", () => {});\n');
  writeFileSync(path.join(repoDir, 'test/extra.test.mjs'), 'import test from "node:test"; test("extra", () => {});\n');

  if (withWorkflow) {
    writeFileSync(path.join(repoDir, '.github/workflows/xieshu-delivery.yml'), [
      'name: Delivery CI',
      'on: [pull_request]',
      'jobs:',
      '  verify:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: npm run typecheck',
      '      - run: npm run hygiene',
      '      - run: npm run check:architecture',
      '      - run: npm test',
      '',
    ].join('\n'));
  }

  if (withManifest) {
    writeFileSync(path.join(repoDir, 'docs/code-governance.json'), JSON.stringify({
      schemaVersion: 1,
      template: 'node-js-ts@1',
      traits: [],
      tier,
      entrypoints: ['package.json', 'README.md'],
      watchGlobs: [],
      protectedPaths: ['docs/code-governance.json'],
      orchestrators: [],
      gates: [
        {
          id: 'typecheck',
          slots: ['typecheck', 'typecheck.static-js-ts'],
          pillar: 'typecheck',
          timings: ['local-ci', 'pr-ci'],
          command: 'npm run typecheck',
          script: 'typecheck',
          anchor: 'scripts/check-types.mjs',
        },
        {
          id: 'hygiene',
          slots: ['hygiene', 'hygiene.no-test-only', 'hygiene.lockfile-integrity'],
          pillar: 'lint',
          timings: ['pre-commit', 'local-ci', 'pr-ci'],
          command: 'npm run hygiene',
          script: 'hygiene',
          anchor: 'scripts/check-hygiene.mjs',
        },
        {
          id: 'architecture',
          slot: 'architecture',
          pillar: 'architecture',
          timings: ['local-ci', 'pr-ci'],
          command: 'npm run check:architecture',
          script: 'check:architecture',
          anchor: 'scripts/check-arch.mjs',
        },
        {
          id: 'test',
          slot: 'test',
          pillar: 'test',
          timings: ['local-ci', 'pr-ci', 'merge-queue'],
          command: 'npm test',
          script: 'test',
        },
      ],
      extraGates: [
        {
          id: 'custom-extra',
          pillar: 'lint',
          timings: ['local-ci'],
          kind: 'custom',
          custom: true,
          command: 'npm run check:custom-extra',
          script: 'check:custom-extra',
          anchor: 'scripts/check-extra.mjs',
          testFiles: ['test/extra.test.mjs'],
          description: '项目特化规范检查',
        },
      ],
      ciBindings: withWorkflow ? [{
        id: '.github/workflows/xieshu-delivery.yml#verify',
        workflow: '.github/workflows/xieshu-delivery.yml',
        job: 'verify',
        timings: ['pr-ci'],
        gates: ['architecture', 'hygiene', 'test', 'typecheck'],
        reportPath: '.xieshu/gate-report.json',
        required: true,
      }] : [],
      waivers: [],
    }, null, 2) + '\n');
  }

  const env = {
    ...smokeGitEnv(),
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, env, encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main');
  git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  if (withConflictHooks) {
    git('config', 'core.hooksPath', '.husky-external');
  }
  git('add', '.');
  git('commit', '--quiet', '-m', 'init fixture');
  const commitSha = git('rev-parse', 'HEAD');
  const workflowBlob = withWorkflow ? git('hash-object', '.github/workflows/xieshu-delivery.yml') : undefined;
  return { repoDir, commitSha, workflowBlob };
}

function makeFakeOrcaCli(rootDir, repos, stateFile) {
  const scriptPath = path.join(rootDir, 'mock-orca-cli.mjs');
  const dataPath = path.join(rootDir, 'mock-orca-repos.json');
  writeFileSync(dataPath, JSON.stringify({ repos }, null, 2));
  writeFileSync(stateFile, JSON.stringify({ launches: [] }, null, 2));
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const { repos } = JSON.parse(readFileSync(${JSON.stringify(dataPath)}, 'utf8'));
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(readFileSync(stateFile, 'utf8'));

if (args[0] === 'repo' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { repos, truncated: false } }));
  process.exit(0);
}
if (args[0] === 'worktree' && args[1] === 'list') {
  const repoArg = args[args.indexOf('--repo') + 1] || '';
  const id = repoArg.replace(/^id:/, '');
  const repo = repos.find(r => r.id === id) || repos[0];
  console.log(JSON.stringify({
    ok: true,
    result: {
      worktrees: repo ? [{ id: 'wt-' + repo.id, isMain: true, path: state.otherTree ? repo.path + '-other' : repo.path, identity: { key: 'wt2:' + repo.id } }] : [],
    },
  }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'launch') {
  const surfaceIdx = args.indexOf('--surface');
  const surface = surfaceIdx >= 0 ? args[surfaceIdx + 1] : null;
  if (surface !== 'chat') {
    console.log(JSON.stringify({ ok: false, error: { code: 'invalid_surface', message: 'missing --surface chat' } }));
    process.exit(1);
  }
  const promptIdx = args.indexOf('--prompt');
  const prompt = promptIdx >= 0 ? args[promptIdx + 1] : '';
  const worktreeIdx = args.indexOf('--worktree');
  const worktreeSel = worktreeIdx >= 0 ? args[worktreeIdx + 1] : '';
  const sessionId = '11111111-2222-4333-8444-' + String(state.launches.length + 1).padStart(12, '0');
  state.launches.push({ sessionId, prompt, args, surface, worktreeSel });
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({
    ok: true,
    result: {
      worktreeId: 'wt-1',
      outcome: { kind: 'structured', sessionId },
      prompt: { outcome: 'journaled' },
    },
  }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'show') {
  const target = (args[2] || '').replace(/^orca_session_id:/, '');
  const found = state.launches.find(l => l.sessionId === target);
  if (!found) {
    console.log(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'session not found' } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, result: { sessionId: found.sessionId, status: 'active' } }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: false, error: { code: 'unsupported', message: 'unsupported mock command: ' + args.join(' ') } }));
process.exit(1);
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('AC2: (repository, commitSha) CI gate-report 持久化只读缓存命中零重复拉取且首屏非阻塞补拉', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-gov-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repository = 'acme/cache-demo';
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const sampleReport = sha => ({
    schemaVersion: 1,
    commitSha: sha,
    repository,
    generatedAt: '2026-12-16T00:00:00Z',
    mode: 'ci',
    gates: [
      { id: 'typecheck', status: 'pass', durationMs: 120, violations: [], skipped: false },
      { id: 'test', status: 'pass', durationMs: 420, violations: [], skipped: false },
    ],
  });

  // 1. ZIP extractor reads deflated gate-report.json cleanly
  const zipBuf = makeSingleFileZip('nested/gate-report.json', Buffer.from(JSON.stringify(sampleReport(sha1))));
  const extracted = extractGateReportFromZip(zipBuf);
  assert.equal(extracted.commitSha, sha1);
  assert.equal(extracted.gates.length, 2);

  // 2. Non-blocking peekOrSchedule coalesces concurrent misses & disk cache prevents duplicate fetches
  let fetchCount = 0;
  let releaseFetch;
  const gatePromise = new Promise(resolve => { releaseFetch = resolve; });

  const cache1 = createCodeGovernanceReportCache({
    cacheDir: dir,
    fetcher: async (repo, sha) => {
      fetchCount += 1;
      await gatePromise;
      return {
        found: true,
        report: sampleReport(sha),
        artifactName: 'gate-report',
        runId: 9001,
        runUrl: `https://github.com/${repo}/actions/runs/9001`,
      };
    },
  });
  t.after(() => cache1.dispose());

  // First & second peekOrSchedule return immediately (non-blocking) and coalesce to 1 fetch
  const first = cache1.peekOrSchedule(repository, sha1);
  const second = cache1.peekOrSchedule(repository, sha1);
  assert.equal(first.hit, false);
  assert.equal(first.status, 'fetching');
  assert.equal(first.scheduled, true);
  assert.equal(second.scheduled, false);
  assert.equal(second.pending, true);

  releaseFetch();
  await cache1.waitForIdle();
  assert.equal(fetchCount, 1);

  // Subsequent reads hit disk cache with ZERO fetcher calls
  const hit1 = cache1.peekOrSchedule(repository, sha1);
  assert.equal(hit1.hit, true);
  assert.equal(hit1.status, 'hit');
  assert.equal(hit1.entry.commitSha, sha1);
  assert.equal(hit1.entry.runId, 9001);
  assert.equal(fetchCount, 1);

  const hit2 = await cache1.getOrFetch(repository, sha1);
  assert.equal(hit2.hit, true);
  assert.equal(hit2.fetched, false);
  assert.equal(fetchCount, 1);

  // Brand new cache instance pointing to the same cacheDir also hits disk with ZERO fetcher calls
  let secondInstanceFetches = 0;
  const cache2 = createCodeGovernanceReportCache({
    cacheDir: dir,
    fetcher: async (_repo, sha) => {
      secondInstanceFetches += 1;
      return { found: true, report: sampleReport(sha), artifactName: 'gate-report', runId: 9002 };
    },
  });
  t.after(() => cache2.dispose());

  const persistedHit = await cache2.getOrFetch(repository, sha1);
  assert.equal(persistedHit.hit, true);
  assert.equal(persistedHit.entry.commitSha, sha1);
  assert.equal(secondInstanceFetches, 0);

  // Different commitSha fetches once and caches independently
  const fetchedSha2 = await cache2.getOrFetch(repository, sha2);
  assert.equal(fetchedSha2.fetched, true);
  assert.equal(fetchedSha2.entry.commitSha, sha2);
  assert.equal(secondInstanceFetches, 1);
  const cachedSha2 = await cache2.getOrFetch(repository, sha2);
  assert.equal(cachedSha2.hit, true);
  assert.equal(secondInstanceFetches, 1);
});

test('AC2 & AC3: 宿主装卸重装、同源校验、4330 策略绑定与豁免代理、仅已接入仓边界、入口 ② 零凭据、入口 ③ 防重与 ④ 冲突不强覆盖', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'xieshu-rg-host-'));
  const statePath = path.join(root, 'registry.sqlite');
  const cacheDir = path.join(root, 'ci-cache');
  const orcaLogFile = path.join(root, 'orca-launches.json');
  const prevOrca = process.env.ORCA_CLI_COMMAND;
  const prevGhToken = process.env.GITHUB_TOKEN;

  const repoReady = 'acme/ready-repo';
  const repoConflict = 'acme/conflict-repo';
  const repoUnreachable = 'acme/unreachable-repo';
  const repoUnregistered = 'acme/unregistered-repo';

  const readyFixture = createManagedRepoFixture(root, repoReady, { withManifest: true, withWorkflow: true, tier: 'standard' });
  const conflictFixture = createManagedRepoFixture(root, repoConflict, { withManifest: true, withWorkflow: true, withConflictHooks: true, tier: 'observe' });
  const unregisteredFixture = createManagedRepoFixture(root, repoUnregistered, { withManifest: true, withWorkflow: true });

  const mockOrca = makeFakeOrcaCli(root, [
    {
      id: 'repo-ready',
      kind: 'git',
      path: readyFixture.repoDir,
      gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repoReady },
    },
    {
      id: 'repo-conflict',
      kind: 'git',
      path: conflictFixture.repoDir,
      gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repoConflict },
    },
    {
      id: 'repo-unregistered',
      kind: 'git',
      path: unregisteredFixture.repoDir,
      gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repoUnregistered },
    },
  ], orcaLogFile);

  process.env.ORCA_CLI_COMMAND = mockOrca;
  delete process.env.GITHUB_TOKEN;

  const store = openProjectStore(statePath);
  let control;
  const ctx = new Context();
  t.after(async () => {
    if (prevOrca === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = prevOrca;
    if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGhToken;
    await ctx.fiber.dispose();
    if (control) await control.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  store.save({
    state: 'active',
    workflowBlob: readyFixture.workflowBlob,
    profile: { repository: repoReady, baseBranch: 'main', workflow: 'xieshu-delivery.yml', job: 'verify', allowedPaths: ['src'] },
  });
  store.save({
    state: 'active',
    workflowBlob: conflictFixture.workflowBlob,
    profile: { repository: repoConflict, baseBranch: 'main', workflow: 'xieshu-delivery.yml', job: 'verify', allowedPaths: ['src'] },
  });
  store.save({
    state: 'active',
    profile: { repository: repoUnreachable, baseBranch: 'main' },
  });
  // Disable L1 gitHooks on repoReady to verify L1 switch-off behavior; keep L1 enabled (default true) on repoConflict.
  const readyId = store.projectIdentity(repoReady).projectId;
  store.putProjectConfig(readyId, { set: { gitHooks: { installationRequested: false } } }, { expectedRevision: 0 });
  const conflictId = store.projectIdentity(repoConflict).projectId;
  store.putProjectConfig(conflictId, { set: { gitHooks: { installationRequested: true } } }, { expectedRevision: 0 });

  // Seed binding & pending waiver on repoConflict
  store.putCodeGovernanceBinding({
    repository: repoConflict,
    template: 'node-js-ts@1',
    traits: [],
    tier: 'observe',
    protectedPaths: ['docs/code-governance.json'],
  }, { operationKey: 'seed-conflict-bind', actorScope: 'test', boundBy: 'test' });
  store.proposeCodeGovernanceWaiver({
    repository: repoConflict,
    id: 'w-pending-1',
    gateId: 'architecture',
    rule: 'missing-required-slot',
    reason: 'migration window',
    expiresAt: '2099-12-31T00:00:00Z',
  }, { operationKey: 'seed-waiver-1', actorScope: 'agent', proposedBy: 'agent' });

  control = await listenCommunication(communicationService(store), {
    port: 0,
    pollIntervalMs: 20,
    codeGovernance: codeGovernanceControl(store),
  });
  const commEnv = { XIESHU_COMMUNICATION_HOME: root };
  grantAccess(store, { role: 'workbench', repository: repoReady, api: control.url, env: commEnv });
  const { file: credentialFile } = grantAccess(store, { role: 'workbench', repository: repoConflict, api: control.url, env: commEnv });

  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const origin = ctx.webServer.getOrigin();
  const page = origin + mount;
  const pluginConfig = {
    repository: repoRoot,
    statePath,
    cacheDir,
    api: control.url,
    credentialFile,
    enableBackgroundCacheFetch: false,
  };

  // Before mount -> 404
  assert.equal((await fetch(page)).status, 404);

  const fiber = await ctx.plugin(repoGovernance, pluginConfig);

  // Page & static assets + CSP + navigation
  const htmlResp = await fetch(page);
  assert.equal(htmlResp.status, 200);
  assert.match(htmlResp.headers.get('content-security-policy'), /default-src 'self'/);
  const html = await htmlResp.text();
  assert.ok(html.includes('多仓 4 维接管健康总览'));
  assert.ok(html.includes('Tab 1 · 7 大机械治理清单'));
  assert.ok(html.includes('Tab 2 · 文档治理台账'));
  assert.ok(!html.includes('Tab 2 · 文档治理台账（预留）'));
  for (const stale of ['governance-overview-tree', 'copy-governance-prompt', 'copy-audit-prompt', 'dispatch-governance', 'governance-dispatch-dialog', 'gate-allowlist-editor']) {
    assert.ok(!html.includes(stale), stale);
  }
  // Legacy /xieshu/governance/ returns 308 redirect to /xieshu/repo-governance/
  for (const legacyPath of ['/xieshu/governance', '/xieshu/governance/']) {
    const redir = await fetch(origin + legacyPath, { redirect: 'manual' });
    assert.equal(redir.status, 308, legacyPath);
    assert.equal(redir.headers.get('location'), '/xieshu/repo-governance/');
  }
  const redirWithQuery = await fetch(origin + '/xieshu/governance/?repository=' + encodeURIComponent(repoReady), { redirect: 'manual' });
  assert.equal(redirWithQuery.status, 308);
  assert.equal(redirWithQuery.headers.get('location'), '/xieshu/repo-governance/?repository=' + encodeURIComponent(repoReady));
  assert.equal((await fetch(origin + '/xieshu/governance/api/governance-dispatch', { method: 'POST', headers: { Origin: origin }, body: '{}' })).status, 405);
  assert.equal((await fetch(origin + '/xieshu/governance/governance.js')).status, 404);
  for (const asset of ['repo-governance.js', 'repo-governance.css', 'shell.css']) {
    assert.equal((await fetch(page + asset)).status, 200, asset);
  }

  // Same-origin checks on GET & POST
  assert.equal((await fetch(page + 'api/overview', { headers: { Origin: 'http://evil.invalid' } })).status, 403);
  assert.equal((await fetch(page + 'api/issue-draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository: repoReady, items: [{ id: 'a' }] }),
  })).status, 403);
  assert.equal((await fetch(page + 'api/code-governance/bindings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: 'http://evil.invalid' },
    body: JSON.stringify({}),
  })).status, 403);

  // Registered-only boundary: overview returns ONLY the 3 registered repos, NOT repoUnregistered
  const overviewRes = await fetch(page + 'api/overview');
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  const overviewRepos = overview.repositories.map(r => r.repository).sort();
  assert.deepEqual(overviewRepos, [repoConflict, repoReady, repoUnreachable]);
  assert.ok(!overviewRepos.includes(repoUnregistered));

  // Unreachable repo MUST be marked unknown
  const unreachableRow = overview.repositories.find(r => r.repository === repoUnreachable);
  assert.equal(unreachableRow.takeover.status, 'unknown');
  assert.equal(unreachableRow.repoReachable, false);

  // Unregistered repo detail MUST be rejected with 404
  const unregisteredDetail = await fetch(page + 'api/detail?repository=' + encodeURIComponent(repoUnregistered));
  assert.equal(unregisteredDetail.status, 404);

  // 4330 Policy Binding proxy: idempotent with same operationKey, 409 on payload mismatch
  const bindPayload = {
    repository: repoReady,
    template: 'node-js-ts@1',
    traits: [],
    tier: 'standard',
    protectedPaths: ['docs/code-governance.json'],
    expectedRevision: 0,
    operationKey: 'host-bind-op-1',
  };
  const postBinding = body => fetch(page + 'api/code-governance/bindings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
  const bind1 = await postBinding(bindPayload);
  assert.equal(bind1.status, 200);
  const bind1Json = await bind1.json();
  assert.equal(bind1Json.binding.revision, 1);

  const bindReplay = await postBinding(bindPayload);
  assert.equal(bindReplay.status, 200);
  assert.deepEqual(await bindReplay.json(), bind1Json);

  const bindConflict = await postBinding({ ...bindPayload, tier: 'strict' });
  assert.equal(bindConflict.status, 409);
  assert.equal((await bindConflict.json()).code, 'idempotency-payload-mismatch');

  // 4330 Waiver approval proxy: idempotent with operationKey, 409 on payload mismatch
  const approveWaiver = body => fetch(page + 'api/code-governance/waivers/w-pending-1/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
  const wApprove1 = await approveWaiver({ repository: repoConflict, operationKey: 'host-waiver-op-1', note: 'ok' });
  assert.equal(wApprove1.status, 200);
  assert.equal((await wApprove1.json()).waiver.status, 'approved');

  const wApproveReplay = await approveWaiver({ repository: repoConflict, operationKey: 'host-waiver-op-1', note: 'ok' });
  assert.equal(wApproveReplay.status, 200);

  const wApproveConflict = await approveWaiver({ repository: repoConflict, operationKey: 'host-waiver-op-1', note: 'changed' });
  assert.equal(wApproveConflict.status, 409);

  // Detail for repoReady: 7 pillars, 6 timings, Pillar ⑤ hooks & Pillar ⑦ CI workflow, project-extra item
  const detailReadyRes = await fetch(page + 'api/detail?repository=' + encodeURIComponent(repoReady));
  assert.equal(detailReadyRes.status, 200);
  const detailReady = await detailReadyRes.json();
  assert.equal(detailReady.pillars.length, 7);
  assert.equal(detailReady.pillarCards.length, 7);
  assert.equal(detailReady.timings.length, 6);
  assert.equal(Object.hasOwn(unreachableRow, 'gateFlow'), false);
  assert.deepEqual(detailReady.gateFlow.routes[0].tasks, ['Node 单测']);
  assert.equal(detailReady.gateFlow.workflows[0].pr, true);
  assert.equal(detailReady.gateFlow.workflows[0].queue, false);
  assert.equal(detailReady.l1Enabled, false);

  const hookItems = detailReady.items.filter(i => i.pillar === 'hook');
  assert.ok(hookItems.some(i => i.id === 'injected:xieshu-cli'));
  assert.ok(hookItems.some(i => i.id === 'injected:pretool-guard'));
  assert.ok(hookItems.some(i => i.id === 'injected:three-client-hooks'));
  const l1ItemReady = hookItems.find(i => i.id === 'injected:l1-git-hooks');
  assert.equal(l1ItemReady.status, 'disabled');
  assert.equal(l1ItemReady.isGap, false);

  const ciItems = detailReady.items.filter(i => i.pillar === 'ci');
  assert.ok(ciItems.some(i => i.id === 'injected:delivery-workflow'));
  assert.ok(ciItems.some(i => i.id === 'ci:gate-report-receipt' && i.status === 'pending-verification'));
  assert.ok(detailReady.items.some(i => i.source === 'project-extra' && i.id === 'extra:custom-extra'));

  // Tab 2 documentGovernance structured projection (injection status, recent commits, 5 zones, actionable items)
  assert.ok(detailReady.documentGovernance, 'detail should include documentGovernance');
  assert.equal(detailReady.documentGovernance.injectionStatus.items.length, 4);
  assert.ok(Array.isArray(detailReady.documentGovernance.recentCommits));
  assert.ok(detailReady.documentGovernance.recentCommits.length >= 1);
  assert.deepEqual(
    detailReady.documentGovernance.zones.map(z => z.id),
    ['resident-entries', 'governance-rules', 'live-docs', 'frozen-drafts', 'actionable-issues'],
  );
  assert.ok(detailReady.documentGovernance.actionableItems.length > 0);

  // Entry ② & Entry ③ work for Tab 2 document governance actionable items
  const docDraftRes = await fetch(page + 'api/issue-draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({
      repository: repoReady,
      items: [detailReady.documentGovernance.actionableItems[0]],
      commitSha: readyFixture.commitSha,
    }),
  });
  assert.equal(docDraftRes.status, 200);
  const docDraft = await docDraftRes.json();
  assert.equal(docDraft.credentialsUsed, false);
  assert.match(docDraft.title, /^docs\(governance\):/);
  const docCard = issueCard(repoReady, 1, docDraft);
  const docItem = detailReady.documentGovernance.actionableItems[0];
  assert.ok(docCard.scope.includes(docItem.id));
  assert.ok(docCard.scope.includes(readyFixture.commitSha));
  assert.match(docCard.excluded, /docs\/history\/.*\.scratch\//);
  assert.ok(docCard.acceptanceItems.AC1.includes(docItem.id));
  assert.doesNotMatch(docDraft.body, /建议办理步骤/);
  assert.deepEqual(docDraft.labels, ['governance', 'documentation']);

  // The dialog might have stayed open while the source repository advanced.
  for (const [commitSha,expected] of [[undefined,400],['deadbeef',400],['0'.repeat(40),422]]) {
    const rejected = await fetch(page + 'api/orca-launch', {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: origin },
      body: JSON.stringify({repository:repoReady,commitSha,itemIds:['slot:architecture'],confirmed:true}),
    });
    assert.equal(rejected.status,expected);
    assert.match((await rejected.json()).error,/提交/);
  }

  // A returned default worktree is never a substitute for the verified source.
  writeFileSync(orcaLogFile, JSON.stringify({launches:[],otherTree:true}));
  const wrongTree = await fetch(page + 'api/orca-launch', {
    method: 'POST', headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({repository:repoReady,commitSha:readyFixture.commitSha,
      itemIds:['slot:architecture'],confirmed:true}),
  });
  assert.equal(wrongTree.status,422);
  assert.match((await wrongTree.json()).error,/工作树/);
  assert.deepEqual(JSON.parse(readFileSync(orcaLogFile, 'utf8')).launches,[]);
  writeFileSync(orcaLogFile, JSON.stringify({launches:[]}));

  const docOrcaRes = await fetch(page + 'api/orca-launch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({
      repository: repoReady,
      commitSha: readyFixture.commitSha,
      itemIds: [detailReady.documentGovernance.actionableItems[0].id],
      items: [detailReady.documentGovernance.actionableItems[0]],
      confirmed: true,
    }),
  });
  assert.equal(docOrcaRes.status, 200);
  const docOrcaJson = await docOrcaRes.json();
  assert.equal(docOrcaJson.launched, true);
  assert.match(docOrcaJson.prompt, /xieshu governance docs check/);
  assert.ok(docOrcaJson.prompt.includes(docItem.id));
  assert.match(docOrcaJson.prompt, /冻结快照/);
  assert.doesNotMatch(docOrcaJson.prompt, /先运行|^\d+\. /m);

  // Category ④ external core.hooksPath conflict on repoConflict: NEVER force-overwritten!
  const detailConflictRes = await fetch(page + 'api/detail?repository=' + encodeURIComponent(repoConflict));
  assert.equal(detailConflictRes.status, 200);
  const detailConflict = await detailConflictRes.json();
  assert.equal(detailConflict.l1Enabled, true);
  const conflictL1 = detailConflict.items.find(i => i.id === 'injected:l1-git-hooks');
  assert.equal(conflictL1.status, 'conflict');
  assert.equal(conflictL1.actionCategory, 'external-prerequisite');
  assert.equal(conflictL1.forceOverwriteBlocked, true);
  assert.ok(detailConflict.externalPrerequisites.some(p => p.id === 'injected:l1-git-hooks' && p.forceOverwriteBlocked));

  const blockedFixRes = await fetch(page + 'api/local-fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({ action: 'git-hooks-install', repository: repoConflict, confirmed: true }),
  });
  assert.equal(blockedFixRes.status, 409);
  const blockedFixJson = await blockedFixRes.json();
  assert.equal(blockedFixJson.code, 'external-hook-conflict');
  assert.equal(blockedFixJson.forceOverwriteBlocked, true);
  // Confirm external core.hooksPath was NOT modified!
  const hooksPathAfter = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
    cwd: conflictFixture.repoDir,
    env: smokeGitEnv(),
    encoding: 'utf8',
  }).trim();
  assert.equal(hooksPathAfter, '.husky-external');

  // Entry ②: GitHub /issues/new?... prefilled URL with zero GitHub write credentials
  const draftRes = await fetch(page + 'api/issue-draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({
      repository: repoReady,
      items: [{ id: 'ci:gate-report-receipt', pillar: 'ci', title: '云端 CI 回执', status: 'pending-verification', detail: '缺少首轮回执' }],
      binding: detailReady.binding,
      commitSha: readyFixture.commitSha,
    }),
  });
  assert.equal(draftRes.status, 200);
  const draft = await draftRes.json();
  assert.equal(draft.credentialsUsed, false);
  const parsedUrl = new URL(draft.url);
  assert.equal(parsedUrl.origin, 'https://github.com');
  assert.equal(parsedUrl.pathname, '/acme/ready-repo/issues/new');
  assert.ok(parsedUrl.searchParams.get('title').includes('云端 CI 回执'));
  assert.ok(parsedUrl.searchParams.get('body').includes(readyFixture.commitSha));
  assert.equal(parsedUrl.searchParams.get('labels'), 'governance');
  const ciCard = issueCard(repoReady, 2, {title: draft.title, body: parsedUrl.searchParams.get('body')});
  assert.match(ciCard.scope, /ci:gate-report-receipt.*缺少首轮回执/);
  assert.match(ciCard.scope, /发布后.*gate-report\.json/);
  assert.match(ciCard.excluded, /降.*双签/);
  assert.match(ciCard.acceptanceItems.AC1, /ci:gate-report-receipt.*本地/);
  assert.doesNotMatch(ciCard.acceptance, /发布后|PR CI/);

  // Entry ③: Orca launch deduplicates by (repository, selectionDigest) regardless of item order
  const launch1 = await fetch(page + 'api/orca-launch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({
      repository: repoReady,
      commitSha: readyFixture.commitSha,
      itemIds: ['ci:gate-report-receipt', 'slot:architecture'],
      confirmed: true,
    }),
  });
  assert.equal(launch1.status, 200);
  const launch1Json = await launch1.json();
  assert.equal(launch1Json.launched, true);
  assert.equal(launch1Json.commitSha, readyFixture.commitSha);
  assert.ok(launch1Json.prompt.includes(readyFixture.commitSha));
  assert.match(launch1Json.prompt, /ci:gate-report-receipt/);
  assert.match(launch1Json.prompt, /slot:architecture/);
  assert.match(launch1Json.prompt, /code-governance\.json.*校验写入/);
  assert.match(launch1Json.prompt, /受测版本.*实际结果.*证据/);
  assert.doesNotMatch(launch1Json.prompt, /先运行|^\d+\. /m);
  assert.equal(launch1Json.deduplicated, false);
  assert.ok(launch1Json.sessionId);

  const launch2 = await fetch(page + 'api/orca-launch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({
      repository: repoReady,
      commitSha: readyFixture.commitSha,
      itemIds: ['slot:architecture', 'ci:gate-report-receipt'],
      confirmed: true,
    }),
  });
  assert.equal(launch2.status, 200);
  const launch2Json = await launch2.json();
  assert.equal(launch2Json.launched, false);
  assert.equal(launch2Json.deduplicated, true);
  assert.equal(launch2Json.selectionDigest, launch1Json.selectionDigest);
  assert.equal(launch2Json.sessionId, launch1Json.sessionId);
  const loggedLaunches = JSON.parse(readFileSync(orcaLogFile, 'utf8')).launches;
  assert.equal(loggedLaunches.length, 2);
  assert.equal(loggedLaunches[0].surface, 'chat');
  assert.equal(loggedLaunches[1].surface, 'chat');

  // Entry ①: injection-apply with expired/unknown planId returns HTTP 409 (never silent 200 success)
  const expiredApply = await fetch(page + 'api/local-fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({
      action: 'injection-apply',
      scope: 'project',
      repository: repoReady,
      planId: '0'.repeat(64),
      confirmed: true,
    }),
  });
  assert.equal(expiredApply.status, 409);
  const expiredApplyJson = await expiredApply.json();
  assert.equal(expiredApplyJson.code, 'injection-plan-expired');
  assert.equal(expiredApplyJson.result?.expired, true);

  // Unmount -> 404; remount -> 200 and state preserved
  await fiber.dispose();
  assert.equal((await fetch(page)).status, 404);
  await ctx.plugin(repoGovernance, pluginConfig);
  assert.equal((await fetch(page)).status, 200);
  const bindingsAfterRemount = await (await fetch(page + 'api/code-governance/bindings?repository=' + encodeURIComponent(repoReady))).json();
  assert.equal(bindingsAfterRemount.binding.revision, 1);
});

test('AC3: 4 维接管总览 5 档语义（pending-verification -> healthy 经 CI 缓存实证、observing、unknown）与客户端筛选/6 泳道切换', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'xieshu-rg-sem-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, 'registry.sqlite');
  const cacheDir = path.join(root, 'cache');

  const repo = 'acme/sem-demo';
  const obsRepo = 'acme/obs-demo';
  const missingRepo = 'acme/offline-demo';
  const f1 = createManagedRepoFixture(root, repo, { withManifest: true, withWorkflow: true, tier: 'standard' });
  const f2 = createManagedRepoFixture(root, obsRepo, { withManifest: true, withWorkflow: true, tier: 'observe' });

  const store = openProjectStore(statePath);
  t.after(() => store.close());
  store.save({
    state: 'active',
    workflowBlob: f1.workflowBlob,
    profile: { repository: repo, baseBranch: 'main', workflow: 'xieshu-delivery.yml', job: 'verify', allowedPaths: ['src'] },
  });
  store.save({
    state: 'active',
    workflowBlob: f2.workflowBlob,
    profile: { repository: obsRepo, baseBranch: 'main', workflow: 'xieshu-delivery.yml', job: 'verify', allowedPaths: ['src'] },
  });
  store.save({
    state: 'active',
    profile: { repository: missingRepo, baseBranch: 'main' },
  });
  store.putCodeGovernanceBinding({
    repository: repo,
    template: 'node-js-ts@1',
    traits: [],
    tier: 'standard',
    protectedPaths: ['docs/code-governance.json'],
  }, { operationKey: 'sem-b1', actorScope: 'test', boundBy: 'test' });
  store.putCodeGovernanceBinding({
    repository: obsRepo,
    template: 'node-js-ts@1',
    traits: [],
    tier: 'observe',
    protectedPaths: ['docs/code-governance.json'],
  }, { operationKey: 'sem-b2', actorScope: 'test', boundBy: 'test' });

  // Disable L1 switch on obsRepo so missing git-hooks does not degrade its observing state
  const obsProjectId = store.projectIdentity(obsRepo).projectId;
  store.putProjectConfig(obsProjectId, { set: { gitHooks: { installationRequested: false } } }, { expectedRevision: 0 });

  const repoDirMap = new Map([
    [repo.toLowerCase(), f1.repoDir],
    [obsRepo.toLowerCase(), f2.repoDir],
  ]);
  const cleanInjection = async project => ({
    items: [
      { id: 'cli', scope: 'user', status: 'pass', reason: 'installed', path: '/tmp/bin/xieshu' },
      { id: 'hook-launcher', scope: 'user', status: 'pass', reason: 'installed', path: '/tmp/bin/xieshu-hook' },
      { id: 'user-pretool-hook-claude', scope: 'user', status: 'pass', configurationStatus: 'pass', reason: 'ok' },
      { id: 'user-stop-hook-claude', scope: 'user', status: 'pass', configurationStatus: 'pass', reason: 'ok' },
      {
        id: 'git-hooks',
        scope: 'repository',
        status: project.profile.repository === repo ? 'pass' : 'missing',
        reason: project.profile.repository === repo ? 'ok' : 'disabled',
      },
    ],
  });
  const cleanDocs = async () => ({ report: { blocked: false, changes: [], dispatchPaths: [] } });
  const cache = createCodeGovernanceReportCache({ cacheDir });
  t.after(() => cache.dispose());

  // 1. Before CI gate-report is cached: repo with all 4 static dims green MUST be pending-verification (never fake healthy!)
  const before = await repoGovernanceOverview(store, {
    statePath, cache, repoDirMap, inspectInjection: cleanInjection, readGovernance: cleanDocs, skipRemote: true,
  });
  assert.equal(before.repositories.find(r => r.repository === repo).takeover.status, 'pending-verification');
  assert.equal(before.repositories.find(r => r.repository === obsRepo).takeover.status, 'observing');
  assert.equal(before.repositories.find(r => r.repository === missingRepo).takeover.status, 'unknown');

  // 2. Write valid SHA-aligned CI gate-report.json into cache -> repo upgrades to healthy!
  cache.writeCached(repo, f1.commitSha, {
    artifactName: 'gate-report',
    runId: 777,
    runUrl: `https://github.com/${repo}/actions/runs/777`,
    report: {
      schemaVersion: 1,
      commitSha: f1.commitSha,
      repository: repo,
      generatedAt: '2026-12-16T00:00:00Z',
      mode: 'ci',
      gates: [
        { id: 'architecture', status: 'pass', durationMs: 10, violations: [], skipped: false },
        { id: 'hygiene', status: 'pass', durationMs: 10, violations: [], skipped: false },
        { id: 'test', status: 'pass', durationMs: 10, violations: [], skipped: false },
        { id: 'typecheck', status: 'pass', durationMs: 10, violations: [], skipped: false },
      ],
    },
  });
  const after = await repoGovernanceOverview(store, {
    statePath, cache, repoDirMap, inspectInjection: cleanInjection, readGovernance: cleanDocs, skipRemote: true,
  });
  const healthyRow = after.repositories.find(r => r.repository === repo);
  assert.equal(healthyRow.takeover.status, 'healthy');
  assert.equal(healthyRow.ciReceipt.status, 'hit');
  assert.equal(healthyRow.ciReceipt.verified, true);

  // 3. Pure Entry ② URL truncation safeguard
  const hugeItems = Array.from({ length: 60 }, (_, idx) => ({
    id: `slot:item-${idx}`,
    pillar: 'lint',
    title: `超长欠账条目名称-${idx}-${'x'.repeat(80)}`,
    status: 'missing',
    detail: '详细说明'.repeat(40),
  }));
  const truncatedDraft = buildGovernanceIssueDraft({ repository: repo, items: hugeItems });
  assert.equal(truncatedDraft.truncated, true);
  assert.ok(truncatedDraft.url.length <= 7200);
  assert.equal(truncatedDraft.credentialsUsed, false);
  const fullCard = issueCard(repo, 3, truncatedDraft);
  assert.equal(Object.keys(fullCard.acceptanceItems).length, hugeItems.length);
  for (const [index, item] of hugeItems.entries()) {
    assert.ok(fullCard.scope.includes(item.title));
    assert.ok(fullCard.acceptanceItems['AC' + (index + 1)].includes('`' + item.id + '`'));
  }
  const partial = new URL(truncatedDraft.url).searchParams.get('body');
  assert.match(partial, /复制完整正文/);
  assert.throws(() => issueCard(repo, 3, {title: truncatedDraft.title, body: partial}), /工单缺少/);
  const longTitle = buildGovernanceIssueDraft({repository: repo, items: [{id: 'docs:link', title: '文'.repeat(1000)}]});
  assert.ok(longTitle.url.length <= 7200);
  assert.ok(issueCard(repo, 3, longTitle).scope.includes('文'.repeat(1000)));
  const mixed = buildGovernanceIssueDraft({repository: repo, commitSha: f1.commitSha, items: [
    {id: 'docs:broken', pillar: 'docs', title: '文档断链', anchor: 'docs/a.md', detail: '注释 <!-- 未闭合'},
    {id: 'slot:architecture', pillar: 'architecture', title: '缺少检查', anchor: 'scripts/check.mjs'},
  ]});
  const mixedCard = issueCard(repo, 4, mixed);
  assert.match(mixedCard.scope, /docs\/a\.md/);
  assert.match(mixedCard.scope, /scripts\/check\.mjs/);
  assert.match(mixedCard.acceptanceItems.AC1, /docs:broken.*文档/);
  assert.match(mixedCard.acceptanceItems.AC2, /slot:architecture.*门禁/);

  // 4. Client JS source filter chips & 7-pillar <-> 6-timing swimlane toggle verification
  const detail = await repoGovernanceDetail(store, repo, {
    statePath, cache, repoDirMap, inspectInjection: cleanInjection, readGovernance: cleanDocs, skipRemote: true,
  });
  const clientScript = readFileSync(new URL('../packages/repo-governance/client/repo-governance.js', import.meta.url), 'utf8');
  class StubElement extends EventTarget {
    constructor(tag = 'div') {
      super();
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.dataset = {};
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.classList = {
        set: new Set(),
        toggle(name, force) {
          if (force) this.set.add(name);
          else this.set.delete(name);
        },
        contains(name) { return this.set.has(name); },
      };
    }
    setAttribute(k, v) { this[k] = v; }
    removeAttribute(k) { delete this[k]; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    scrollIntoView() {}
  }
  const elements = new Map();
  const getEl = id => {
    if (!elements.has(id)) elements.set(id, new StubElement());
    return elements.get(id);
  };
  const sourceChips = ['all', 'xieshu-injected', 'template-required', 'project-extra', 'gap'].map(val => {
    const btn = new StubElement('button');
    btn.dataset.sourceFilter = val;
    return btn;
  });
  const layoutChips = ['pillars', 'timings'].map(val => {
    const btn = new StubElement('button');
    btn.dataset.layoutMode = val;
    return btn;
  });
  const doc = {
    getElementById: getEl,
    createElement: tag => new StubElement(tag),
    createTextNode: text => String(text),
    querySelectorAll: selector => {
      if (selector === '[data-source-filter]') return sourceChips;
      if (selector === '[data-layout-mode]') return layoutChips;
      return [];
    },
  };
  const harness = runInNewContext(
    clientScript.slice(0, clientScript.lastIndexOf('bindEvents();')) + '\n({ state, renderDetail, renderChecklist, syncToggleButtons, filteredChecklistItems });',
    {
      document: doc,
      URL,
      URLSearchParams,
      location: { href: 'http://127.0.0.1:4328/xieshu/repo-governance/', search: '' },
      history: { replaceState() {} },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    },
  );
  harness.state.detail = detail;
  harness.renderDetail();

  // Default layout: 7 pillar groups
  assert.equal(getEl('checklist-container').children.length, 7);
  assert.equal(getEl('pillar-cards').children.length, 7);

  // Switch to 6 timing swimlanes
  harness.state.layoutMode = 'timings';
  harness.renderChecklist();
  assert.equal(getEl('checklist-container').children.length, 6);
  assert.deepEqual(
    getEl('checklist-container').children.map(n => n.dataset.timingLane),
    ['pretool', 'pre-commit', 'submit', 'local-ci', 'pr-ci', 'merge-queue'],
  );

  // Source filters
  harness.state.sourceFilter = 'xieshu-injected';
  assert.ok(harness.filteredChecklistItems(detail.items).every(i => i.source === 'xieshu-injected'));
  harness.state.sourceFilter = 'project-extra';
  assert.equal(harness.filteredChecklistItems(detail.items).length, 1);
  assert.equal(harness.filteredChecklistItems(detail.items)[0].id, 'extra:custom-extra');
  harness.state.sourceFilter = 'template-required';
  assert.ok(harness.filteredChecklistItems(detail.items).every(i => i.source === 'template-required'));
  harness.state.sourceFilter = 'gap';
  assert.ok(harness.filteredChecklistItems(detail.items).every(i => i.isGap === true));

  // 5. Regression: cli status (missing / drifted / conflict / launcher-directory-not-on-path) must surface in Pillar ⑤ even when hook-launcher is pass
  for (const scenario of [
    {
      cli: { id: 'cli', scope: 'user', status: 'missing', reason: 'not-installed', path: '/tmp/.local/bin/xieshu' },
      expectedStatus: 'missing',
      expectedAction: 'local-fix',
      expectedLocalFix: 'injection-sync-user',
      expectPrereq: false,
    },
    {
      cli: { id: 'cli', scope: 'user', status: 'drifted', reason: 'managed-file-differs', path: '/tmp/.local/bin/xieshu' },
      expectedStatus: 'drifted',
      expectedAction: 'local-fix',
      expectedLocalFix: 'injection-sync-user',
      expectPrereq: false,
    },
    {
      cli: { id: 'cli', scope: 'user', status: 'conflict', reason: 'other-entry-with-same-name', path: '/tmp/.local/bin/xieshu' },
      expectedStatus: 'conflict',
      expectedAction: 'external-prerequisite',
      expectedLocalFix: undefined,
      expectPrereq: true,
    },
    {
      cli: { id: 'cli', scope: 'user', status: 'disabled', reason: 'launcher-directory-not-on-path', path: '/tmp/.local/bin/xieshu' },
      expectedStatus: 'disabled',
      expectedAction: 'external-prerequisite',
      expectedLocalFix: undefined,
      expectPrereq: true,
    },
  ]) {
    const cliDetail = await repoGovernanceDetail(store, repo, {
      statePath,
      cache,
      repoDirMap,
      inspectInjection: async () => ({
        items: [
          scenario.cli,
          { id: 'hook-launcher', scope: 'user', status: 'pass', reason: 'installed', path: '/tmp/.local/bin/xieshu-hook' },
          { id: 'user-pretool-hook-claude', scope: 'user', status: 'pass', configurationStatus: 'pass', reason: 'ok' },
          { id: 'user-stop-hook-claude', scope: 'user', status: 'pass', configurationStatus: 'pass', reason: 'ok' },
          { id: 'git-hooks', scope: 'repository', status: 'pass', reason: 'ok' },
        ],
      }),
      readGovernance: cleanDocs,
      skipRemote: true,
    });
    const cliCardItem = cliDetail.items.find(item => item.id === 'injected:xieshu-cli');
    assert.equal(cliCardItem.status, scenario.expectedStatus);
    assert.equal(cliCardItem.isGap, true);
    assert.equal(cliCardItem.actionCategory, scenario.expectedAction);
    assert.equal(cliCardItem.localFixAction, scenario.expectedLocalFix);
    const hookPillar = cliDetail.pillarCards.find(card => card.id === 'hook');
    assert.ok(hookPillar.gaps >= 1);
    assert.equal(hookPillar.status, scenario.expectedStatus);
    const cliPrereq = cliDetail.externalPrerequisites.find(p => p.id === 'injected:xieshu-cli');
    assert.equal(Boolean(cliPrereq), scenario.expectPrereq);
    if (scenario.cli.reason === 'launcher-directory-not-on-path') {
      assert.match(cliCardItem.detail, /launcher-directory-not-on-path|PATH/);
      assert.match(cliPrereq.guidance, /PATH/);
    }
  }

  // 6. Regression: client runLocalInjectionSync never swallows expired / blockers / failed results as success (even on HTTP 200)
  for (const failureCase of [
    {
      label: 'expired',
      applyResponse: { ok: true, status: 200, body: { result: { expired: true, blockers: [], results: [] } } },
      expectedPattern: /过期/,
    },
    {
      label: 'blockers',
      applyResponse: { ok: true, status: 200, body: { result: { expired: false, blockers: [{ repository: repo, reasons: ['uninstall-in-progress'] }], results: [] } } },
      expectedPattern: /阻断|uninstall-in-progress/,
    },
    {
      label: 'failed-step',
      applyResponse: { ok: true, status: 200, body: { result: { expired: false, blockers: [], results: [{ id: 'cli', status: 'failed', reason: 'EACCES' }] } } },
      expectedPattern: /失败.*cli.*EACCES/,
    },
    {
      label: 'http-409',
      applyResponse: { ok: false, status: 409, body: { error: '注入预览计划已过期', result: { expired: true, blockers: [], results: [] } } },
      expectedPattern: /过期/,
    },
  ]) {
    let callIdx = 0;
    const failureHarness = runInNewContext(
      clientScript.slice(0, clientScript.lastIndexOf('bindEvents();')) + '\n({ state, runLocalInjectionSync });',
      {
        document: doc,
        confirm: () => true,
        URL,
        URLSearchParams,
        location: { href: 'http://127.0.0.1:4328/xieshu/repo-governance/', search: '' },
        history: { replaceState() {} },
        fetch: async () => {
          callIdx += 1;
          if (callIdx === 1) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ plan: { planId: 'a'.repeat(64), scope: 'project', repository: repo, items: [], blockers: [] } }),
            };
          }
          return {
            ok: failureCase.applyResponse.ok,
            status: failureCase.applyResponse.status,
            json: async () => failureCase.applyResponse.body,
          };
        },
      },
    );
    failureHarness.state.selectedRepo = repo;
    failureHarness.state.detail = { repository: repo, commitSha: 'a'.repeat(40) };
    await failureHarness.runLocalInjectionSync('project');
    const noticeEl = getEl('notice-banner');
    assert.equal(noticeEl.hidden, false, `${failureCase.label} should show notice banner`);
    assert.equal(noticeEl.dataset.kind, 'error', `${failureCase.label} should set error notice kind`);
    assert.match(noticeEl.textContent, failureCase.expectedPattern, `${failureCase.label} should surface real reason`);
    assert.doesNotMatch(noticeEl.textContent, /同步完成/, `${failureCase.label} must never report sync completed`);
  }

  // 7. Regression: l1Enabled strictly follows store.gitHookDemand(repo).demanders (even when project-level default stays true)
  const containerOffRepo = 'acme/container-off-demo';
  const readonlyRepo = 'acme/readonly-only-demo';
  const pausedRepo = 'acme/paused-demo';
  const fContainerOff = createManagedRepoFixture(root, containerOffRepo, { withManifest: true, withWorkflow: true, tier: 'standard' });
  const fReadonly = createManagedRepoFixture(root, readonlyRepo, { withManifest: true, withWorkflow: true, tier: 'standard' });
  const fPaused = createManagedRepoFixture(root, pausedRepo, { withManifest: true, withWorkflow: true, tier: 'standard' });

  store.save({
    state: 'active',
    workflowBlob: fContainerOff.workflowBlob,
    profile: { repository: containerOffRepo, baseBranch: 'main', workflow: 'xieshu-delivery.yml', job: 'verify', allowedPaths: ['src'] },
  });
  const containerOffId = store.projectIdentity(containerOffRepo).projectId;
  store.putContainerConfigOverride(
    containerOffId,
    'single-pr-default',
    { set: { 'gitHooks.installationRequested': false } },
    { expectedRevision: 0 },
  );

  store.save({
    state: 'active',
    profile: { repository: readonlyRepo, baseBranch: 'main', containers: { 'read-only-acceptance': {} } },
  });

  store.save({
    state: 'paused',
    workflowBlob: fPaused.workflowBlob,
    profile: { repository: pausedRepo, baseBranch: 'main', workflow: 'xieshu-delivery.yml', job: 'verify', allowedPaths: ['src'] },
  });

  for (const [r, fixture] of [[containerOffRepo, fContainerOff], [readonlyRepo, fReadonly], [pausedRepo, fPaused]]) {
    assert.equal(store.gitHookDemand(r).demanders.length, 0, `${r} should have zero effective gitHookDemand`);
    store.putCodeGovernanceBinding({
      repository: r,
      template: 'node-js-ts@1',
      traits: [],
      tier: 'standard',
      protectedPaths: ['docs/code-governance.json'],
    }, { operationKey: `l1-reg-${r}`, actorScope: 'test', boundBy: 'test' });
    cache.writeCached(r, fixture.commitSha, {
      artifactName: 'gate-report',
      runId: 888,
      runUrl: `https://github.com/${r}/actions/runs/888`,
      report: {
        schemaVersion: 1,
        commitSha: fixture.commitSha,
        repository: r,
        generatedAt: '2026-12-16T00:00:00Z',
        mode: 'ci',
        gates: [
          { id: 'architecture', status: 'pass', durationMs: 10, violations: [], skipped: false },
          { id: 'hygiene', status: 'pass', durationMs: 10, violations: [], skipped: false },
          { id: 'test', status: 'pass', durationMs: 10, violations: [], skipped: false },
          { id: 'typecheck', status: 'pass', durationMs: 10, violations: [], skipped: false },
        ],
      },
    });
    repoDirMap.set(r.toLowerCase(), fixture.repoDir);
  }

  const disabledGitHookInjection = async () => ({
    items: [
      { id: 'cli', scope: 'user', status: 'pass', reason: 'installed', path: '/tmp/bin/xieshu' },
      { id: 'hook-launcher', scope: 'user', status: 'pass', reason: 'installed', path: '/tmp/bin/xieshu-hook' },
      { id: 'user-pretool-hook-claude', scope: 'user', status: 'pass', configurationStatus: 'pass', reason: 'ok' },
      { id: 'user-stop-hook-claude', scope: 'user', status: 'pass', configurationStatus: 'pass', reason: 'ok' },
      { id: 'git-hooks', scope: 'repository', status: 'disabled', reason: '项目级 Git 钩子开关已停用' },
    ],
  });

  for (const [r, expectedTakeover] of [
    [containerOffRepo, 'healthy'],
    [readonlyRepo, 'healthy'],
    [pausedRepo, 'needs-attention'],
  ]) {
    const det = await repoGovernanceDetail(store, r, {
      statePath,
      cache,
      repoDirMap,
      inspectInjection: disabledGitHookInjection,
      readGovernance: cleanDocs,
      skipRemote: true,
    });
    assert.equal(det.l1Enabled, false, `${r} l1Enabled should be false`);
    assert.equal(det.takeover.dimensions.injection.status, 'pass', `${r} injection dimension must stay pass when L1 disabled`);
    assert.equal(det.takeover.status, expectedTakeover, `${r} takeover status should match expected`);
    const l1Item = det.items.find(item => item.id === 'injected:l1-git-hooks');
    assert.equal(l1Item.status, 'disabled', `${r} L1 item status should be disabled`);
    assert.equal(l1Item.isGap, false, `${r} L1 item must not be a gap`);
    assert.equal(l1Item.actionCategory, 'none', `${r} L1 item must not offer local-fix`);
    assert.equal(l1Item.localFixAction, undefined, `${r} L1 item must not offer git-hooks-install`);
  }
});

test('治理派工先登记意图，并发与丢失回执只能核对同一请求', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(),'governance-intent-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repository = 'acme/demo', commitSha = 'a'.repeat(40), ledgerFile = path.join(root,'ledger.json');
  const store = {get:()=>({profile:{repository}})};
  let writes = 0;
  const run = async (cmd,args) => {
    if (cmd==='git') return args[0]==='remote' ? 'https://github.com/acme/demo.git' : commitSha;
    const ok = result=>JSON.stringify({ok:true,result});
    if (args[0]==='repo') return ok({repos:[{id:'repo',kind:'git',path:root,
      gitRemoteIdentity:{remoteName:'origin',canonicalKey:'github.com/acme/demo'}}]});
    if (args[0]==='worktree') return ok({worktrees:[{id:'tree',path:root}]});
    assert.equal(args[1],'launch');
    writes++;
    const entry=Object.values(JSON.parse(readFileSync(ledgerFile)).entries)[0];
    assert.ok(entry.operationKey);
    return JSON.stringify({ok:false,error:{message:'回执不明',data:{effectsApplied:true,receipt:{requestId:'r1',sessionId:'unconfirmed'}}}});
  };
  const start=()=>launchGovernanceOrcaSession(store,{repository,commitSha,agent:'codex',run,ledgerFile,itemIds:['gate:test']});
  const results=await Promise.allSettled([start(),start()]);
  assert.ok(results.every(r=>r.status==='rejected'));
  await assert.rejects(start(),/原操作键/);
  assert.equal(writes,1);
  const entry=Object.values(JSON.parse(readFileSync(ledgerFile)).entries)[0];
  assert.equal(entry.requestId,'r1');
  assert.equal(entry.pending,true);
  assert.equal(entry.sessionId,'unconfirmed');
  writeFileSync(ledgerFile,'{');
  await assert.rejects(start(),/记录损坏/);
  assert.equal(writes,1);
});

test('丢失治理派工回执后只凭原工作树、会话与带原操作键的首条简报恢复，证据冲突不重发', async t => {
  for (const knownSession of [true, false]) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'governance-readback-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repository = 'acme/demo', commitSha = 'b'.repeat(40);
    const ledgerFile = path.join(root, 'ledger.json');
    const entry = () => Object.values(JSON.parse(readFileSync(ledgerFile)).entries)[0];
    const store = { get: () => ({ profile: { repository } }) };
    const tree = { id: 'tree', path: root, identity: { key: 'wt2:demo' }, projectId: 'github:' + repository };
    const session = '11111111-2222-4333-8444-000000000001';
    const other = '11111111-2222-4333-8444-000000000002';
    let prompt, fault, writes = 0;
    const ok = result => JSON.stringify({ ok: true, result });
    const run = async (cmd, args) => {
      if (cmd === 'git') return args[0] === 'remote' ? 'https://github.com/acme/demo.git' : commitSha;
      if (args[0] === 'repo') return ok({ repos: [{ id: 'repo', kind: 'git', path: root,
        gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' } }] });
      if (args[0] === 'worktree' && args[1] === 'list') return ok({ worktrees: [tree] });
      if (args[0] === 'worktree' && args[1] === 'show') {
        return ok({ worktree: fault === 'identity' ? { ...tree, identity: { key: 'wt2:changed' } } : tree });
      }
      assert.equal(args[0], 'agent');
      if (args[1] === 'launch') {
        writes++;
        prompt = args[args.indexOf('--prompt') + 1];
        return JSON.stringify({ ok: false, error: { message: '超时', data: { effectsApplied: true,
          receipt: { requestId: 'r1', ...(knownSession && { sessionId: session }) } } } });
      }
      if (args[1] === 'list') {
        const ids = fault === 'ambiguous' ? [session, other] : [session];
        return ok({ truncated: fault === 'truncated',
          agents: ids.map(orcaSessionId => ({ orcaSessionId, agent: 'codex', kind: 'chat', worktreeId: tree.id })) });
      }
      const orcaSessionId = args[2].slice('orca_session_id:'.length);
      if (args[1] === 'show') return ok({ orcaSessionId, places: [{ worktreeId: fault === 'tree' ? 'other' : tree.id }] });
      assert.equal(args[1], 'read');
      if (fault === 'offline') throw new Error('原会话暂不可读');
      return ok({ orcaSessionId: fault === 'session' ? other : orcaSessionId, kind: 'chat',
        agent: fault === 'agent' ? 'claude' : 'codex', limited: fault === 'limited',
        entries: [{ kind: 'message', role: 'user', text: fault === 'prompt' ? prompt + ' changed' : prompt }] });
    };
    const start = (sha = commitSha) => launchGovernanceOrcaSession(store, {
      repository, commitSha: sha, agent: 'codex', run, ledgerFile, itemIds: ['gate:test'],
    });
    await assert.rejects(start(), /原操作键/);
    const original = entry();
    assert.ok(prompt.includes(original.operationKey));
    assert.equal(original.pending, true);
    await assert.rejects(start('c'.repeat(40)));
    for (fault of ['offline', 'session', 'identity', 'tree', 'agent', 'limited', 'prompt',
      ...(knownSession ? [] : ['ambiguous', 'truncated'])]) {
      await assert.rejects(start(), /原操作键/);
      assert.deepEqual(entry(), original);
    }
    fault = null;
    const recovered = await start();
    assert.equal(recovered.launched, false);
    assert.equal(recovered.deduplicated, true);
    assert.equal(recovered.sessionId, session);
    assert.equal(entry().pending, false);
    assert.equal(entry().operationKey, original.operationKey);
    assert.equal(entry().requestId, 'r1');
    assert.equal((await start()).sessionId, session);
    assert.equal(writes, 1);
  }
});

test('门禁执行图只读解析工作流事件、Git 钩子、编排器和各检查直接引用的模块', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'governance-flow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git('config', 'core.hooksPath', 'hooks');
  for (const dir of ['hooks', 'scripts', '.github/workflows']) mkdirSync(path.join(root, dir), { recursive: true });
  const write = (file, text) => writeFileSync(path.join(root, file), text);
  write('hooks/pre-push', '#!/bin/sh\nexit 1');
  write('hooks/pre-commit', '#!/bin/sh\nexit 1');
  chmodSync(path.join(root, 'hooks/pre-push'), 0o755);
  write('package.json', JSON.stringify({ scripts: {
    'check:first': 'node scripts/check-a.mjs', test: 'node scripts/run.mjs',
  } }));
  write('scripts/run.mjs', `
    import './check-a.mjs'
    import { b } from './check-b.mjs'
    // import './check-ignored.mjs'
    throw Error('不得执行或返回源码')
  `);
  write('scripts/check-ignored.mjs', '');
  write('scripts/check-a.mjs', "import './shared.mjs'; import './private.mjs'");
  write('scripts/check-b.mjs', "import './shared.mjs'; export const b = 2");
  write('scripts/shared.mjs', '');
  write('scripts/private.mjs', '');
  write('.github/workflows/both.yml', 'on: [pull_request, merge_group]\njobs: { check: { steps: [{ run: npm test -- --secret }] } }');
  write('.github/workflows/extra.yml', 'on: pull_request\njobs: { pack: { steps: [{ run: node x.mjs --verify-pack }] } }');
  write('.github/workflows/unused.yml', 'on: push\njobs: {}');
  write('.github/workflows/bad.yml', 'invalid: [');
  const snapshot = collectRepoSnapshot(root);
  const flow = governanceFlow(root, snapshot, null);
  assert.deepEqual(flow.hooks, ['pre-push']);
  assert.ok(flow.entryFiles.some(row => row.file === 'scripts/shared.mjs' && row.exists && row.roles.includes('公共模块')));
  assert.ok(flow.entryFiles.some(row => row.file === 'docs/code-governance.json' && !row.exists));
  assert.deepEqual(flow.workflows.map(w => [w.pr, w.queue, w.jobs[0].commands]),
    [[true, true, ['npm test']], [true, false, ['打包校验']]]);
  assert.match(flow.warnings[0], /bad.yml/);
  assert.doesNotMatch(JSON.stringify(flow), /不得执行|secret|ignored/);
  const [testRoute, checkRoute] = flow.routes;
  assert.equal(testRoute.command, 'npm test');
  assert.equal(testRoute.runner, 'scripts/run.mjs');
  assert.equal(testRoute.checks.length, 2);
  assert.equal(testRoute.checks[0].command, 'npm run check:first');
  assert.deepEqual(testRoute.modules.map(mod => mod.users.length), [2, 1]);
  assert.equal(checkRoute.checks.length, 1);
  const declared = governanceFlow(root, snapshot, { orchestrators: [{ id: 'custom', gates: ['a'] }],
    gates: [{ id: 'a', anchor: 'scripts/check-a.mjs' }] });
  assert.deepEqual(declared.routes[0].modules[0].users, ['a']);
  assert.equal(governanceFlow(null, null, null), null);
});

test('云端计划只合并同一快照的两份回执，最新重测未完成时不回退到旧尝试', async t => {
  const { fetchCiGateReportArtifact } = await import('../src/control/code-governance-cache.mjs');
  const repository = 'acme/demo';
  const sha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const testedSha = 'c'.repeat(40);
  const sources = { main: 'main.yml', quality: 'quality.yml', mainIds: ['test'], planDigest: 'd'.repeat(64) };
  const runs = [sources.main, sources.quality].map((path, i) => ({ path, id: i + 1, head_sha: sha,
    event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1 }));
  const report = (id, runId) => ({ repository, commitSha: sha, mode: 'ci', gates: [
    { id, scope: id, durationMs: 4, violations: [], skipped: false, status: 'pass' }],
  execution: { version: 1, timing: 'pr-ci', planDigest: sources.planDigest, runId, attempt: 1, baseSha, testedSha } });
  const main = report('test', '1');
  const extra = report('pack', '2');
  const runGh = async ([url]) => {
    if (url.includes('runs?')) return { workflow_runs: runs };
    if (url.includes('/runs/1/')) return { artifacts: [
      { id: 10, name: 'gate-report-main-1-1' },
      { id: 11, name: `delivery-verification-1-1-${sha}-${baseSha}-${testedSha}` },
    ] };
    if (url.includes('/runs/2/')) return { artifacts: [{ id: 20, name: 'gate-report-quality-2-1' }] };
    return makeSingleFileZip('gate-report.json', Buffer.from(JSON.stringify(url.includes('/10/') ? main : extra)));
  };
  const fetch = () => fetchCiGateReportArtifact(repository, sha, { runGh, sources });
  const result = await fetch();
  assert.equal(result.source, 'planned-pr-ci');
  assert.equal(result.report.gates.length, 2);
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-plan-cache-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const cache = createCodeGovernanceReportCache({ cacheDir, fetcher: async (repo, commit, options) =>
    fetchCiGateReportArtifact(repo, commit, { ...options, runGh }) });
  t.after(() => cache.dispose());
  cache.writeCached(repository, sha, { ...result, fetchedAt: '2000-01-01T00:00:00Z' });
  assert.equal(cache.peekOrSchedule(repository, sha, { sources, schedule: false }).hit, false);
  const refreshed = await cache.getOrFetch(repository, sha, { sources });
  assert.equal(refreshed.fetched, true);
  assert.equal(refreshed.entry.report.gates.length, 2);
  assert.equal((await cache.getOrFetch(repository, sha, { sources })).hit, true);
  extra.execution.baseSha = sha;
  await assert.rejects(fetch, /基线/);
  runs[0].run_attempt = 2;
  assert.equal((await fetch()).found, false);
  runs[0].status = 'in_progress';
  assert.equal((await fetch()).found, false);
});

test('合并提交仅在干净合并树且父提交基线、全量门禁和交付回执齐备时复用 PR CI 实证', async t => {
  const { fetchCiGateReportArtifact } = await import('../src/control/code-governance-cache.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-merge-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: smokeGitEnv() }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  assert.equal(collectRepoSnapshot(dir).mergeProof, undefined);

  git('checkout', '-qb', 'feat');
  writeFileSync(path.join(dir, 'b.txt'), 'feat\n');
  git('add', 'b.txt');
  git('commit', '-qm', 'feat');
  const headSha = git('rev-parse', 'HEAD');

  git('checkout', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'Merge PR #1', 'feat');
  const cleanMergeSha = git('rev-parse', 'HEAD');
  const cleanSnap = collectRepoSnapshot(dir);
  assert.deepEqual(cleanSnap.mergeProof, { mergeSha: cleanMergeSha, baseSha, headSha });

  // 反例：合并提交被夹带额外修改（树与 merge-tree(p1, p2) 不一致）时绝不产生 mergeProof
  git('reset', '--hard', '-q', baseSha);
  git('merge', '--no-ff', '--no-commit', 'feat');
  writeFileSync(path.join(dir, 'sneaky.txt'), 'untested edit\n');
  git('add', 'sneaky.txt');
  git('commit', '-qm', 'Tampered merge');
  assert.equal(collectRepoSnapshot(dir).mergeProof, undefined);

  const repository = 'acme/demo';
  const testedSha = 'e'.repeat(40);
  const mergeProof = { mergeSha: cleanMergeSha, baseSha, headSha };
  const sources = { main: 'main.yml', mainIds: ['test'], planDigest: 'd'.repeat(64), mergeProof };
  let reportBaseSha = baseSha;
  let unselected;
  let includeDeliveryProof = true;
  const runGh = async ([url]) => {
    const attempt = unselected ? 1 : 2;
    if (url.includes(`head_sha=${cleanMergeSha}`)) return { workflow_runs: [] };
    if (url.includes(`head_sha=${headSha}`)) {
      return {
        workflow_runs: [{
          path: 'main.yml',
          id: 9,
          head_sha: headSha,
          event: 'pull_request',
          status: 'completed',
          conclusion: 'success',
          run_attempt: attempt,
          html_url: 'https://github.com/acme/demo/actions/runs/9',
        }],
      };
    }
    if (url.includes('/runs/9/artifacts')) {
      return {
        artifacts: [
          { id: 90, name: `gate-report-main-9-${attempt}` },
          ...(includeDeliveryProof ? [{ id: 91, name: `delivery-verification-9-${attempt}-${headSha}-${reportBaseSha}-${testedSha}` }] : []),
        ],
      };
    }
    const payload = {
      repository,
      commitSha: headSha,
      mode: 'ci',
      gates: [{ id: 'test', scope: 'test', durationMs: 5, violations: [], skipped: false, status: 'pass' }],
      execution: {
        version: 1,
        timing: 'pr-ci',
        planDigest: sources.planDigest,
        runId: '9',
        attempt,
        baseSha: reportBaseSha,
        testedSha,
        ...(unselected ? { unselected } : {}),
      },
    };
    return makeSingleFileZip('gate-report.json', Buffer.from(JSON.stringify(payload)));
  };

  // 正例：干净合并树 + 基线一致 + 交付回执齐全 + 无 unselected
  const ok = await fetchCiGateReportArtifact(repository, cleanMergeSha, { runGh, sources });
  assert.equal(ok.found, true);
  assert.deepEqual(ok.mergeProof, mergeProof);
  assert.equal(ok.report.commitSha, headSha);

  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-merge-cache-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const cache = createCodeGovernanceReportCache({
    cacheDir,
    fetcher: (repo, commit, options) => fetchCiGateReportArtifact(repo, commit, { ...options, runGh }),
  });
  t.after(() => cache.dispose());
  const cached = await cache.getOrFetch(repository, cleanMergeSha, { sources });
  assert.equal(cached.fetched, true);
  assert.equal(cache.peekOrSchedule(repository, cleanMergeSha, { sources, schedule: false }).hit, true);
  // 若工作树失去 mergeProof，缓存立即失效
  assert.equal(cache.peekOrSchedule(repository, cleanMergeSha, {
    sources: { main: 'main.yml', mainIds: ['test'], planDigest: sources.planDigest },
    schedule: false,
  }).hit, false);

  // 反例 1：合并前基线漂移（其他 PR 插队合入且未重测）
  reportBaseSha = '9'.repeat(40);
  const drifted = await fetchCiGateReportArtifact(repository, cleanMergeSha, { runGh, sources });
  assert.equal(drifted.found, false);
  assert.match(drifted.reason, /基线已漂移/);
  reportBaseSha = baseSha;

  // 反例 2：PR 首轮含未选中的条件门禁
  unselected = ['test:integration'];
  const partial = await fetchCiGateReportArtifact(repository, cleanMergeSha, { runGh, sources });
  assert.equal(partial.found, false);
  assert.match(partial.reason, /未选中的条件门禁/);
  unselected = undefined;

  // 反例 3：缺少 delivery-verification 完整交付回执
  includeDeliveryProof = false;
  const incomplete = await fetchCiGateReportArtifact(repository, cleanMergeSha, { runGh, sources });
  assert.equal(incomplete.found, false);
  assert.match(incomplete.reason, /完整交付核验/);
});
