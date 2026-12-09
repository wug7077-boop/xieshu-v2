import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as investigations from '@xieshu-v2/investigations';
import * as worktrees from '@xieshu-v2/worktrees';
import { command } from '../src/agents/native-orca.mjs';
import { topicGit } from '../src/control/clarification-files.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { clarification, clarificationReview } from '../src/control/requirement-clarification.mjs';
import { worktreeMarker } from '../src/domain/worktree-naming.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const repository = 'acme/demo';
const investigationMount = '/xieshu/investigations/';
const worktreeMount = '/xieshu/worktrees/';

async function host(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-readonly-host-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(temp, {recursive: true, force: true});
  });
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  return {temp, ctx, origin: ctx.webServer.getOrigin()};
}

async function mockOrca(t, temp, source) {
  const orca = path.join(temp, 'orca-fixture.cjs');
  await writeFile(orca, '#!' + process.execPath + '\n' + source, { mode: 0o755 });
  const previousOrca = process.env.ORCA_CLI_COMMAND;
  process.env.ORCA_CLI_COMMAND = orca;
  t.after(() => {
    if (previousOrca === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = previousOrca;
  });
}

async function investigationFixture(t, temp) {
  const dir = path.join(temp, 'registry');
  const statePath = path.join(dir, 'registry.sqlite');
  const source = path.join(temp, 'source');
  const topic = 'cold-preview';
  const operationKey = randomUUID();
  const threadId = 'cold-preview-thread';
  const session = randomUUID();
  await mkdir(source);
  topicGit(source, ['init', '-b', 'main']);
  topicGit(source, ['config', 'user.name', 'Fixture']);
  topicGit(source, ['config', 'user.email', 'fixture@example.org']);
  topicGit(source, ['remote', 'add', 'origin', 'https://github.com/' + repository + '.git']);
  topicGit(source, ['commit', '--allow-empty', '-m', 'baseline']);
  const codeBase = topicGit(source, ['rev-parse', 'HEAD']).trim();

  const repo = {id: 'repo-1', path: source, kind: 'git',
    gitRemoteIdentity: {canonicalKey: 'github.com/' + repository, remoteName: 'origin'}};
  function worktree(name, branch, comment) {
    const treePath = path.join(temp, name);
    topicGit(source, ['worktree', 'add', '-b', branch, treePath, codeBase]);
    return {id: repo.id + '::' + treePath, repoId: repo.id, projectId: 'github:' + repository,
      path: treePath, branch: 'refs/heads/' + branch, identity: {key: 'wt2:fixture:' + name},
      comment, displayName: name};
  }
  const topicTree = worktree('clarification-' + topic, 'xieshu/clarification/' + topic, worktreeMarker('clarification', operationKey));
  const target = worktree('investigator', 'investigator', '');

  // Substitute only native Orca lookups. The HTTP bundle runs the real project CLI, Git and SQLite.
  const replies = path.join(temp, 'orca-fixture.json');
  await writeFile(replies, JSON.stringify({repo, trees: [topicTree, target]}));
  await mockOrca(t, temp, `
const {readFileSync} = require('node:fs');
const {repo, trees} = JSON.parse(readFileSync(${JSON.stringify(replies)}, 'utf8'));
const [group, action, flag, selector] = process.argv.slice(2);
let result;
if (group === 'repo' && action === 'list') result = {repos: [repo], truncated: false};
if (group === 'worktree' && action === 'show' && flag === '--worktree') {
  result = {worktree: trees.find(tree => selector === 'identity:' + tree.identity.key)};
}
if (!result) throw new Error('Unexpected Orca command: ' + process.argv.slice(2).join(' '));
console.log(JSON.stringify({ok: true, result}));
`);

  const store = openProjectStore(statePath);
  try {
    store.put({profile: {repository, baseBranch: 'main'}, state: 'active'});
    store.putClarificationTopic({repository, topic, operationKey,
      tree: {id: topicTree.id, repoId: repo.id, path: topicTree.path, identity: topicTree.identity.key,
        branch: topicTree.branch, gitDir: topicGit(topicTree.path, ['rev-parse', '--absolute-git-dir']).trim()},
      version: null, epoch: 0, findings: []});
    store.putCommunicationThread({threadId, repository, issue: null, task: threadId, sessionId: session,
      boundAt: new Date().toISOString(), readSequence: 0});
  } finally {
    store.close();
  }
  await command(process.execPath, ['bin/project.mjs', 'config', 'set', '--repository', repository, '--state', statePath,
    '--expected-revision', '0', '--operation-key', 'enable-clarification', 'clarification.enabled=true'], root);
  const draft = {
    title: '核对冷库预览', context: '主题树已经提交草稿', goal: '回读完整草稿',
    boundaries: ['只读原决定'], examples: ['登记目录为 0555'],
    investigation: {objective: '回读固定草稿', permissions: ['只读固定提交'], questions: ['草稿是否可回读？']},
  };
  const options = {filename: statePath, session};
  await clarification('save', repository, topic, {expectedVersion: null, draft}, options);
  const proposal = await clarification('preview', repository, topic, {
    decisionId: 'cold-preview-1', targetIdentity: target.identity.key, codeBase, runId: 'run_fixture',
  }, options);
  return {dir, statePath, proposal, repo, target, topicTree, replies};
}

function investigationRequest(origin, action, input, headers = {}) {
  return fetch(origin + investigationMount + 'api/investigations/' + action, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: origin, ...headers},
    body: JSON.stringify({repository, ...input}),
  });
}

test('AC2 pending investigation preview reads the complete draft without taking a write lock', async t => {
  const {temp, ctx, origin} = await host(t);
  const {dir, statePath, proposal} = await investigationFixture(t, temp);
  await ctx.plugin(investigations, {repository: root, statePath});
  const before = await readFile(statePath);
  const input = {decisionId: proposal.decisionId};
  const checkPreview = async () => {
    const response = await investigationRequest(origin, 'review', input);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), {
      ...input, status: 'pending', revision: proposal.revision, binding: proposal.binding,
      markdown: proposal.markdown, approvalChannel: 'workbench', threadId: proposal.threadId,
      previewSequence: proposal.previewSequence, dispatch: null, findings: [],
    });
    assert.deepEqual(await readFile(statePath), before);
    assert.deepEqual(await readdir(dir), ['registry.sqlite']);
  };
  await t.test('cold 0444 registry in a 0555 directory', async () => {
    assert.deepEqual(await readdir(dir), ['registry.sqlite']);
    await chmod(statePath, 0o444);
    await chmod(dir, 0o555);
    try {
      await checkPreview();
    } finally {
      await chmod(dir, 0o700);
      await chmod(statePath, 0o600);
    }
  });
  await t.test('another connection holds the reserved write lock', async () => {
    const writer = new DatabaseSync(statePath);
    try {
      writer.exec('BEGIN IMMEDIATE');
      await checkPreview();
    } finally {
      writer.close();
    }
  });
});

test('standalone investigations reads the channel and list, refuses writes, and preserves state on remount', async t => {
  const { temp, ctx, origin } = await host(t);
  const { statePath, proposal } = await investigationFixture(t, temp);
  const config = { repository: root, statePath };
  const url = origin + investigationMount;
  const instance = await ctx.plugin(investigations, config);
  const html = await (await fetch(url)).text();
  assert.ok(html.includes('href="/xieshu/investigations/" aria-current="page"'));
  for (const asset of ['shell.css', 'investigations.css', 'investigations.js']) {
    assert.equal((await fetch(url + asset, { method: 'HEAD' })).status, 200, asset);
  }
  const script = await (await fetch(url + 'investigations.js')).text();
  assert.ok(script.includes("fetch('api/channel')"));
  assert.ok(!script.includes('api/plugins'));
  assert.equal((await fetch(url + 'api/plugins')).status, 404);
  assert.equal((await fetch(url + 'api/channel?scope=global')).status, 400);
  assert.deepEqual(await (await fetch(url + 'api/repositories')).json(), { repositories: [repository] });
  const channel = async () => (await fetch(url + 'api/channel')).json();
  assert.deepEqual(await channel(), { channel: 'workbench' });

  const read = () => investigationRequest(origin, 'list', {});
  const [entry] = await (await read()).json();
  assert.equal(entry.decisionId, proposal.decisionId);
  assert.equal(entry.status, 'pending');
  const input = { decisionId: proposal.decisionId };
  const refused = await investigationRequest(origin, 'approve', { ...input, revision: proposal.revision });
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /调查详情只提供查询与回读/);
  assert.equal((await investigationRequest(origin, 'dispatch', input)).status, 405);
  assert.equal((await investigationRequest(origin, 'review', input, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await investigationRequest(origin, 'review', input, { Origin: '' })).status, 403);
  assert.equal((await investigationRequest(origin, 'review', input, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await investigationRequest(origin, 'review', { decisionId: '../bad' })).status, 400);
  assert.equal((await investigationRequest(origin, 'review', { ...input, extra: true })).status, 400);
  assert.equal((await fetch(url + 'api/investigations/review')).status, 405);

  await command(process.execPath, ['bin/project.mjs', 'config', 'set', '--global', '--state', statePath,
    '--expected-revision', '0', '--operation-key', 'channel', 'interaction.operatorChannel=main-agent'], root);
  const before = await readFile(statePath);
  assert.deepEqual(await channel(), { channel: 'main-agent' });
  assert.deepEqual(await (await read()).json(), [entry]);
  await instance.dispose();
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await read()).status, 404);
  await ctx.plugin(investigations, config);
  assert.deepEqual(await channel(), { channel: 'main-agent' });
  assert.deepEqual(await (await read()).json(), [entry]);
  assert.deepEqual(await readFile(statePath), before);
});

test('pending investigation readback detects a changed native tree and a revision changed during lookup', async t => {
  const { temp, ctx, origin } = await host(t);
  const { statePath, proposal, repo, target, topicTree, replies } = await investigationFixture(t, temp);
  await ctx.plugin(investigations, { repository: root, statePath });
  const input = { decisionId: proposal.decisionId };
  await writeFile(replies, JSON.stringify({ repo, trees: [topicTree, { ...target, id: 'repo-1::moved' }] }));
  const changed = await investigationRequest(origin, 'review', input);
  assert.equal(changed.status, 422);
  assert.match((await changed.json()).error, /目标树绑定已改变/);
  await writeFile(replies, JSON.stringify({ repo, trees: [topicTree, target] }));

  const run = async (program, args, cwd) => {
    if (args[0] === 'worktree' && args[1] === 'show' && args[3] === 'identity:' + target.identity.key) {
      const writer = openProjectStore(statePath);
      try {
        const decision = writer.investigationDecision(proposal.decisionId);
        writer.putInvestigationDecision({ ...decision, revision: 'f'.repeat(64) });
      } finally {
        writer.close();
      }
    }
    return command(program, args, cwd);
  };
  await assert.rejects(clarificationReview('review', repository, input, { filename: statePath, run }), /调查版本已变化/);
});

test('standalone worktrees detaches routes before an accepted inventory finishes and can remount', { timeout: 15_000 }, async t => {
  const { temp, ctx, origin } = await host(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const upstream = createServer(async (_req, res) => {
    started.resolve();
    await release.promise;
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const gate = 'http://127.0.0.1:' + upstream.address().port;
  await mockOrca(t, temp, `
const [group, action] = process.argv.slice(2);
const respond = result => console.log(JSON.stringify({ok: true, result}));
if (group === 'repo' && action === 'list') respond({repos: [], truncated: false});
else if (group === 'worktree' && action === 'ps') {
  fetch(${JSON.stringify(gate)}).then(() => respond({worktrees: [], truncated: false}));
} else throw new Error('Unexpected Orca command');
`);
  const statePath = path.join(temp, 'registry.sqlite');
  const config = { repository: root, statePath };
  const url = origin + worktreeMount;
  const endpoint = url + 'api/worktrees';
  const instance = await ctx.plugin(worktrees, config);
  const html = await (await fetch(url)).text();
  assert.ok(html.includes('href="/xieshu/worktrees/" aria-current="page"'));
  for (const asset of ['shell.css', 'worktrees.css', 'worktrees.js']) {
    assert.equal((await fetch(url + asset, { method: 'HEAD' })).status, 200, asset);
  }
  assert.equal((await fetch(url + 'worktrees.js', { method: 'POST' })).status, 405);
  assert.equal((await fetch(endpoint + '?repository=acme%2Fdemo')).status, 400);
  assert.equal((await fetch(endpoint, { headers: { Origin: 'https://example.invalid' } })).status, 403);

  const inflight = fetch(endpoint);
  try {
    await Promise.race([started.promise, inflight.then(() => assert.fail('inventory completed before Orca replied'))]);
    let disposed = false;
    const disposing = instance.dispose().then(() => { disposed = true; });
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(endpoint)).status, 404);
    assert.equal(disposed, false);
    release.resolve();
    const receipt = await inflight;
    assert.equal(receipt.status, 200);
    const inventory = await receipt.json();
    assert.deepEqual(inventory.rows, []);
    await disposing;
    await ctx.plugin(worktrees, config);
    assert.equal((await fetch(url)).status, 200);
    assert.deepEqual(await (await fetch(endpoint)).json(), inventory);
    assert.deepEqual(await readdir(temp), ['orca-fixture.cjs']);
  } finally {
    release.resolve();
  }
});

test('read-only page bundles refuse a non-loopback host', () => {
  const ctx = { webServer: { host: '0.0.0.0', getOrigin: () => 'http://0.0.0.0:4328' } };
  for (const plugin of [worktrees, investigations]) {
    assert.throws(() => plugin.apply(ctx, { repository: root }), /本机回环地址/);
  }
});

function worktreePage(fetch) {
  const byId = new Map();
  const element = () => {
    const node = { children: [], dataset: {}, attributes: {}, listeners: {}, value: '' };
    return Object.assign(node, {
      classList: { add(name) { node.className = [node.className, name].filter(Boolean).join(' '); } },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren() { this.children = []; },
      insertRow() { const row = element(); this.children.push(row); return row; },
      insertCell() { const cell = element(); this.children.push(cell); return cell; },
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); },
    });
  };
  const filters = ['all', 'xieshu', 'unconfirmed', 'naming-pending'].map(filter => {
    const button = element();
    button.dataset.filter = filter;
    return button;
  });
  const document = {
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, element());
      return byId.get(id);
    },
    createElement: element,
    createTextNode: textContent => ({textContent, children: []}),
    querySelectorAll: selector => (selector === '[data-filter]' ? filters : []),
  };
  const text = node => [node.textContent ?? '', ...node.children.map(text)].join('');
  return { document, fetch, crypto: globalThis.crypto, byId, filters, text };
}

test('工作树页经控制端盘点 Orca 环境，回读归属、绑定与命名待补原因', async t => {
  const { temp, ctx, origin } = await host(t);
  // 隔离的 Orca 替身、临时源仓库与登记库：盘点只读这三处，不碰本机的 Orca 环境与登记。
  const repository = 'acme/demo';
  const threadId = issueTaskId(repository, 14);
  const operationId = '5f1d9a3c-2a1e-4a7a-9a2c-6f2f6c9f0a11';
  const workerOperationId = '8e0a4a9e-6a1e-4d0a-9c3f-4a4c0f1d2b33';
  const workerName = threadId + '-' + workerOperationId;
  const source = path.join(temp, 'source');
  await command('git', ['init', '--quiet', '-b', 'main', source], root);
  const removedParent = path.join(temp, 'trees', threadId);
  const treePath = path.join(temp, 'trees', 'issue');
  const workerPath = path.join(temp, 'trees', 'worker');
  const identity = { intake: 'wt2:local:tree14', worker: 'wt3:local:worker', manual: 'wt4:local:manual' };
  // 回执行形状与 Orca 一致：每行以 worktreeId 标识，目录工作区没有原生身份；父树移除后 ps 不再带 parentWorktreeId。
  const common = { repoId: 'repo-1', projectId: 'github:acme/demo' };
  const native = (worktreeId, extra) => ({ ...common, worktreeId, ...extra });
  const nativeTrees = [
    native('repo-1::' + source, { identity: { key: 'wt2:local:main' }, path: source, branch: 'refs/heads/main',
      isMainWorktree: true, displayName: 'demo 主树' }),
    { ...common, worktreeId: 'repo-1::notes', workspaceKind: 'folder-workspace', path: path.join(temp, 'notes'), displayName: '笔记目录' },
    native('repo-1::' + treePath, { identity: { key: identity.intake }, path: treePath, branch: 'refs/heads/xieshu/' + threadId,
      displayName: threadId, comment: 'xieshu-issue-intake ' + operationId, linkedIssue: 14 }),
    native('repo-1::' + workerPath, { identity: { key: identity.worker }, path: workerPath,
      branch: 'refs/heads/xieshu/worker/' + workerName, displayName: workerName,
      comment: 'xieshu-issue-delegation ' + workerName, linkedIssue: 14 }),
    native('repo-1::manual', { identity: { key: identity.manual }, path: path.join(temp, 'manual'),
      branch: 'refs/heads/manual-fix', displayName: '#14 手工修复', linkedIssue: 14 }),
  ];
  const failFlag = path.join(temp, 'orca-unavailable');
  const binary = path.join(temp, 'orca-fixture.cjs');
  await writeFile(binary, `#!/usr/bin/env node
const { existsSync } = require('node:fs');
const [area, action, flag, value] = process.argv.slice(2);
const repo = ${JSON.stringify({ id: 'repo-1', kind: 'git', path: source,
    gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' } })};
const worktrees = ${JSON.stringify(nativeTrees)};
if (existsSync(${JSON.stringify(failFlag)})) { console.error('Orca 环境暂不可用'); process.exit(1); }
let result;
if (area === 'repo' && action === 'list') result = { repos: [repo] };
if (area === 'worktree' && action === 'ps') result = { worktrees, truncated: false };
// 父树移除后，历史父子关系只在单树详情里保留。
if (area === 'worktree' && action === 'show' && flag === '--worktree') {
  const tree = worktrees.find(item => 'identity:' + item.identity?.key === value);
  result = { worktree: tree && { ...tree, workspaceLineage: { parentWorkspaceKey: 'worktree:repo-1::' + ${JSON.stringify(removedParent)} } } };
}
if (!result) process.exit(1);
console.log(JSON.stringify({ ok: true, result }));
`, { mode: 0o700 });

  // 保存交付树原始命名绑定，Worker 的写者声明可和历史父子关系互证。
  const recordedAt = '2026-11-29T00:00:00.000Z';
  const bindingLabel = '切片 S1 · ' + threadId;
  const statePath = path.join(temp, 'registry.sqlite');
  const registry = openProjectStore(statePath);
  registry.put({ profile: { repository }, state: 'active' });
  registry.putOperation(repository, { id: threadId + '-intake', type: 'issueTaskIntake',
    intakeRequest: { workflowId: threadId, issue: 14, issueTitle: 'Sparse input' } });
  registry.putWorktreeName({ repository, identity: identity.intake, source: 'intake', operationKey: operationId, issue: 14,
    worktreeId: nativeTrees[2].worktreeId, branch: nativeTrees[2].branch, marker: nativeTrees[2].comment,
    state: 'pending', reason: 'orca-timeout', plannedName: '#14 Sparse input', observedName: threadId, attempts: 1, updatedAt: recordedAt });
  registry.putWorktreeBinding({ repository, identity: identity.intake, kind: 'slice', operationKey: 'slice-op-1',
    label: bindingLabel, recordedAt });
  registry.close();
  const workerGitDir = path.join(source, '.git', 'worktrees', 'worker');
  await mkdir(workerGitDir, { recursive: true });
  const writers = await openWriterClaims(source);
  try {
    writers.acquire({ repository, workspaceIdentity: identity.worker, gitDir: workerGitDir, workflowId: threadId,
      sliceId: 'issue-delegation', operationId: workerOperationId, scopeDigest: 'a'.repeat(64) });
  } finally {
    writers.close();
  }

  const inherited = process.env.ORCA_CLI_COMMAND;
  process.env.ORCA_CLI_COMMAND = binary;
  t.after(() => {
    if (inherited === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = inherited;
  });
  const worktreesMount = '/xieshu/worktrees/';
  const instance = await ctx.plugin(worktrees, { repository: root, statePath });

  const page = await fetch(origin + worktreesMount);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>工作树<\/h1>/);
  assert.match(html, /href="\/xieshu\/worktrees\/" aria-current="page"/);
  const script = await fetch(origin + worktreesMount + 'worktrees.js');
  assert.equal(script.status, 200);
  const scriptSource = await script.text();
  assert.match(scriptSource, /api\/worktrees/);
  assert.doesNotMatch(scriptSource, /innerHTML|insertAdjacentHTML/);

  const endpoint = origin + worktreesMount + 'api/worktrees';
  const response = await fetch(endpoint);
  assert.equal(response.status, 200, await response.clone().text());
  const inventory = await response.json();
  assert.deepEqual(inventory.plugin, { id: 'orca-issue-display-name', enabled: true });
  assert.deepEqual(inventory.summary, { total: 5, truncated: false, xieshu: 2, unconfirmed: 1, namingPending: 2, lineageLimited: 0 });
  const row = key => inventory.rows.find(item => item.identity === key);
  const intake = row(identity.intake);
  assert.deepEqual([intake.source, intake.status, intake.attribution, intake.issueUrl, intake.operationKey,
    intake.displayName, intake.plannedName],
  ['intake', 'confirmed', '#14 Sparse input', 'https://github.com/acme/demo/issues/14', operationId, threadId, '#14 Sparse input']);
  assert.deepEqual(intake.bindings, [{ kind: 'slice', operationKey: 'slice-op-1', label: bindingLabel, recordedAt }]);
  assert.deepEqual([intake.naming.state, intake.naming.reason, intake.naming.reasonText, intake.naming.attempts],
    ['pending', 'orca-timeout', 'Orca 显示名操作超时，回执不明', 1]);
  // 父树已移除的 Worker 树由历史父子关系和写者声明互证；没有角色证据时只给已核实的类别。
  const worker = row(identity.worker);
  assert.deepEqual([worker.source, worker.status, worker.plannedName, worker.parent.state, worker.parent.path,
    worker.naming.state, worker.naming.reason],
  ['delegation', 'confirmed', '工单 #14 · Worker', 'removed', removedParent, 'missing', 'unrecorded']);
  const manual = row(identity.manual);
  assert.deepEqual([manual.source, manual.status, manual.naming.state, manual.note],
    ['external', 'unconfirmed', 'not-applicable', '没有协枢建树标记；名称形似工单号；仅关联 Issue 14']);
  assert.deepEqual(inventory.rows.filter(item => ['folder', 'main'].includes(item.kind))
    .map(item => [item.kind, item.identity, item.status, item.displayName, item.attribution]),
  [['folder', null, 'confirmed', '笔记目录', null], ['main', 'wt2:local:main', 'confirmed', 'demo 主树', null]]);

  // 只读接口：同源读取，不带查询参数，不提供写入。
  assert.equal((await fetch(endpoint, { method: 'HEAD' })).status, 200);
  const write = await fetch(endpoint, { method: 'POST', headers: { Origin: origin } });
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('allow'), 'GET, HEAD');
  assert.equal((await fetch(endpoint + '?repository=acme%2Fdemo')).status, 400);
  assert.equal((await fetch(endpoint, { headers: { Origin: 'https://example.invalid' } })).status, 403);

  // 页面脚本在极简页面模型里真实执行，回读的就是上面的接口结果。
  const model = worktreePage(url => fetch(origin + worktreesMount + url));
  await runInNewContext(`(async () => {\n${scriptSource}\n})()`, model);
  // 每棵工作树占两行：清单行与默认收起的明细行。
  const rows = () => model.byId.get('worktree-list').children.filter(item => item.children.length === 7);
  const detail = index => model.text(model.byId.get('worktree-list').children[2 * index + 1]);
  const names = () => rows().map(item => item.children[0].children[0].textContent);
  assert.equal(model.text(model.byId.get('worktree-plugin')), '命名开关 orca-issue-display-name：已启用');
  assert.equal(model.text(model.byId.get('worktree-summary')), '共 5 棵 · 协枢树 2 · 来源待确认 1 · 命名待补 2');
  assert.deepEqual(names(), [threadId, workerName, '#14 手工修复', '笔记目录', 'demo 主树']);
  assert.deepEqual(rows()[0].children.map(cell => model.text(cell)).slice(1, 6),
    ['#14 Sparse inputIssue #14', '已核实工单交付树', '—', bindingLabel, '待补Orca 显示名操作超时，回执不明']);
  assert.equal(rows()[0].children[1].children[1].children[0].href, 'https://github.com/acme/demo/issues/14');
  const intakeDetail = detail(0);
  assert.match(intakeDetail, /原操作键5f1d9a3c-2a1e-4a7a-9a2c-6f2f6c9f0a11/);
  assert.match(intakeDetail, /命名记录Orca 显示名操作超时，回执不明 · 已尝试 1 次/);
  assert.deepEqual(rows().slice(1).map(item => item.children.slice(2, 5).map(cell => model.text(cell))), [
    ['已核实Worker 树', '已移除 · ' + threadId, 'issue-delegation · ' + workerOperationId + ' · reserved'],
    ['来源待确认其他工作树', '—', '—'],
    ['已核实目录工作区', '—', '—'],
    ['已核实主工作树', '—', '—'],
  ]);
  assert.match(detail(1), new RegExp('父树路径' + removedParent));
  assert.match(detail(2), /没有协枢建树标记；名称形似工单号；仅关联 Issue 14/);
  // 「查看」只展开这一棵树的明细，再点收起。
  const expand = rows()[0].children[6].children[0];
  expand.listeners.click[0]();
  assert.deepEqual([model.byId.get('worktree-list').children[1].hidden, expand.textContent, expand.attributes['aria-expanded']],
    [false, '收起', 'true']);
  expand.listeners.click[0]();
  assert.equal(model.byId.get('worktree-list').children[1].hidden, true);

  const click = filter => model.filters.find(button => button.dataset.filter === filter).listeners.click[0]();
  click('naming-pending');
  assert.deepEqual(names(), [threadId, workerName]);
  assert.equal(model.filters.map(button => button.attributes['aria-pressed']).join(), 'false,false,false,true');
  click('unconfirmed');
  assert.deepEqual(names(), ['#14 手工修复']);
  click('xieshu');
  assert.deepEqual(names(), [threadId, workerName]);
  click('all');
  model.byId.get('worktree-search').value = '手工';
  model.byId.get('worktree-search').listeners.input[0]();
  assert.deepEqual(names(), ['#14 手工修复']);

  // 盘点尚未返回时切换筛选，不会把空清单渲染成「没有可枚举的工作树」。
  const waiting = worktreePage(() => new Promise(() => {}));
  runInNewContext(`(async () => {\n${scriptSource}\n})()`, waiting);
  waiting.filters[3].listeners.click[0]();
  assert.deepEqual([waiting.byId.get('worktree-empty').hidden, waiting.text(waiting.byId.get('worktree-feedback'))],
    [true, '正在盘点 Orca 工作树…']);

  // 命名开关的状态随盘点回读；停用只影响新建与补名，待补记录保留。
  await command(process.execPath, ['bin/project.mjs', 'config', 'set', '--global', '--state', statePath,
    '--expected-revision', '0', '--operation-key', 'worktree-naming', 'orca.worktreeDisplayName=false'], root);
  const disabled = await (await fetch(endpoint)).json();
  assert.deepEqual([disabled.plugin.enabled, disabled.rows.find(item => item.identity === identity.intake).naming.reason], [false, 'orca-timeout']);

  // 读不到 Orca 环境时只给出原因，不带回命令行细节；页面保留上一份结果并提示刷新。
  await writeFile(failFlag, '');
  const failed = await fetch(endpoint);
  assert.equal(failed.status, 422);
  assert.deepEqual(await failed.json(), { error: '读取 Orca 环境失败，请核对 Orca 是否可用' });
  await runInNewContext(`(async () => {\n${scriptSource}\n})()`, model);
  assert.equal(model.text(model.byId.get('worktree-feedback')), '读取 Orca 环境失败，请核对 Orca 是否可用');
  assert.deepEqual(names(), ['#14 手工修复']);
  assert.equal(model.byId.get('refresh-worktrees').disabled, false);

  await instance.dispose();
  assert.equal((await fetch(origin + worktreesMount)).status, 404);
  assert.equal((await fetch(endpoint)).status, 404);
});
