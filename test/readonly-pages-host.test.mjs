import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as investigations from '@xieshu-v2/investigations';
import * as worktrees from '@xieshu-v2/worktrees';
import { command } from '../src/agents/native-orca.mjs';
import { topicGit } from '../src/control/clarification-files.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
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
  await setFlowPluginEnabled('requirement-clarification', true, {filename: statePath, repository});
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
  assert.ok(!html.includes('href="/xieshu/flow-plugins/"'));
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

  await setFlowPluginEnabled('workbench-control', false, { filename: statePath });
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
  assert.ok(!html.includes('href="/xieshu/flow-plugins/"'));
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
