import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as agentProfilesPage from '@xieshu-v2/agent-profiles';
import { clearAgentModelCache, readInstalledOrcaAgents, readOrcaModelCatalog } from '../src/agents/agent-catalog.mjs';
import { startOrcaWorker } from '../src/agents/worker-dispatch.mjs';
import { startWorkspaceWriter } from '../src/agents/workspace-writer.mjs';
import {
  agentCatalog, listAgentProfiles, listRoleAgentModels, resetAgentProfile, resolveRoleAgentProfile, setAgentProfile,
} from '../src/control/agent-profiles.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { issueReviewSettings, listFlowPlugins, setIssueReviewSettings } from '../src/control/flow-plugins.mjs';
import { admitProjectTask } from '../src/control/project-admission.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { workbenchCommands } from '../src/control/workbench-commands.mjs';
import {
  AGENT_ROLE_CATALOG, effortsForRole, isAgentEffort, isAgentModelId, normalizeAgentProfilePatch, normalizeModelCatalogEntry,
  resolveAgentProfile,
} from '../src/platform/contracts/agent-profiles.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const repository = 'acme/demo';
const otherRepository = 'acme/other';
const repoScope = 'repository:' + repository;
const sessionId = '70679c61-b820-4641-beac-3b8316d26a73';
const at = '2026-12-06T00:00:00.000Z';
const envelope = result => JSON.stringify({ ok: true, result });
const flag = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const desktopModel = normalizeModelCatalogEntry({
  id: 'family/fast[1m]', label: ' Orca fast ', isDefault: true, description: '模型说明',
  efforts: [{ value: 'medium', label: '中' }, { value: 'high', label: '高' }], defaultEffort: 'medium',
  chatEfforts: [{ value: 'ultracode', label: 'Ultracode' }],
});

async function tempDir(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-agent-profiles-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('profile patches validate roles, scopes, IDs and effort and clear dependent fields on change', () => {
  const patch = (input, options) => normalizeAgentProfilePatch({ role: 'review', ...input }, {
    scope: repoScope, inheritedAgent: 'claude', now: () => at, ...options,
  });
  assert.equal(AGENT_ROLE_CATALOG.length, 9);
  const prior = patch({ agent: 'claude', model: ' family/fast[1m] ', effort: ' high ' });
  assert.deepEqual(prior, { role: 'review', scope: repoScope, agent: 'claude', model: desktopModel.id, effort: 'high', updatedAt: at });
  assert.deepEqual(patch({ agent: 'claude' }, { previous: prior }), prior);
  assert.equal(patch({ effort: 'medium' }, { previous: prior }).effort, 'medium');
  assert.equal(patch({ effort: '' }, { previous: prior }).effort, null);
  assert.deepEqual(patch({ agent: 'codex' }, { previous: prior }), { ...prior, agent: 'codex', model: null, effort: null });
  assert.deepEqual(patch({ model: 'next-model' }, { previous: prior }), { ...prior, model: 'next-model', effort: null });
  assert.deepEqual(patch({ model: null }, { previous: prior }), { ...prior, model: null, effort: null });
  assert.equal(patch({ model: 'inherited-agent' }).agent, 'claude');
  assert.equal(patch({ model: 'chat', effort: 'ultracode' }).effort, 'ultracode');
  for (const [input, options, code] of [
    [{role: 'unknown', agent: 'claude'}, {}, 'invalid-agent-role'],
    [{agent: 'claude'}, {scope: 'thread:thread-id'}, 'invalid-agent-scope'],
    [{agent: 'claude'}, {scope: 'repository:'}, 'invalid-agent-scope'],
    [{}, {}, 'invalid-agent-profile'],
    [{agent: 'future'}, {}, 'invalid-agent-type'],
    [{agent: 'antigravity', role: 'acceptance'}, {}, 'invalid-agent-type'],
    [{agent: 'antigravity', role: 'observer'}, {}, 'invalid-agent-type'],
    [{model: 'only-model'}, {inheritedAgent: null}, 'invalid-agent-type'],
    [{model: '-flag'}, {}, 'invalid-agent-model'],
    [{model: 'model id'}, {}, 'invalid-agent-model'],
    [{model: false}, {}, 'invalid-agent-profile'],
    [{effort: 'high'}, {}, 'effort-requires-model'],
    [{model: 'chat', effort: 'high"\nkey'}, {}, 'invalid-agent-effort'],
    ...['turbo', 'ultracode', 'ultra'].map(effort => [{model: 'chat', effort, role: 'observer'}, {}, 'invalid-agent-effort']),
  ]) assert.throws(() => patch(input, options), {status: 422, code});
  assert.equal(patch({agent: 'codex', model: 'observer', effort: 'ultra', role: 'observer'}).effort, 'ultra');
  assert.equal(isAgentModelId('x'.repeat(129)), false);
  assert.equal(isAgentModelId('model\u200bhidden'), false);
  assert.equal(isAgentEffort('x_high-2'), true);
  assert.equal(isAgentEffort('x'.repeat(33)), false);
});

test('resolution takes the most specific allowed complete configuration and falls back to the environment', () => {
  const threadId = 'observer-thread';
  const threadScope = 'thread:' + threadId;
  const row = (scope, role, model, agent = 'codex') => ({scope, role, agent, model, effort: 'high'});
  const records = [
    row(threadScope, 'observer', 'thread'), row(repoScope, 'observer', 'repository'),
    row('global', 'observer', 'global'), row(repoScope, 'default', 'repo-default'), row('global', 'default', 'global-default'),
  ];
  const expected = ['thread', 'repository', 'global', 'repository-default', 'global-default'];
  for (const [index, source] of expected.entries()) {
    const result = resolveAgentProfile({role: 'observer', repository: 'ACME/Demo', threadId,
      records: records.slice(index), envAgent: 'claude'});
    assert.deepEqual([result.source, result.model, result.effort], [source, records[index].model, 'high']);
  }
  const base = {role: 'acceptance', repository, records: [row(repoScope, 'default', 'desktop-only', 'antigravity')]};
  assert.equal(resolveAgentProfile({...base, envAgent: '  codex  '}).source, 'env');
  assert.equal(resolveAgentProfile({...base, envAgent: 'codex'}).agent, 'codex');
  assert.equal(resolveAgentProfile({...base, envAgent: 'antigravity'}).agent, 'claude');
  assert.throws(() => resolveAgentProfile({...base, envAgent: 'antigravity', strictEnv: true}), /PreToolUse/);
  assert.throws(() => resolveAgentProfile({...base, envAgent: 'unknown', strictEnv: true}), /不支持的 Orca/);
  const legacyRecord = row(repoScope, 'review', 'legacy', 'claude');
  assert.equal(resolveAgentProfile({role: 'review', repository, legacyRecord,
    records: [row('global', 'review', 'global')]}).source, 'legacy-flow-plugin');
  assert.equal(resolveAgentProfile({role: 'review', repository, legacyRecord,
    records: [row(repoScope, 'review', 'review')]}).source, 'repository');
  for (const effort of ['turbo', 'ultracode']) {
    const resolved = resolveAgentProfile({role: 'observer', records: [{...records[4], effort}]});
    assert.deepEqual([resolved.source, resolved.agent, resolved.model, resolved.effort], ['global-default', 'codex', 'global-default', null]);
  }
  const old = {...records[2], agent: 'claude', effort: 'ultra'};
  assert.equal(normalizeAgentProfilePatch({role: 'observer', model: old.model}, {scope: 'global', previous: old}).effort, null);
});

test('Orca discovery normalizes installed agents and model metadata, caches success and honors forced refresh', async t => {
  const selectors = [];
  const run = async (_program, args) => {
    assert.deepEqual(args.slice(0, 2), ['agent', 'installed']);
    selectors.push(flag(args, '--worktree'));
    return envelope({ agents: [{ id: 'codex', name: ' Codex CLI ', default: true }, { id: 'custom', name: 'Custom' }] });
  };
  assert.deepEqual((await readInstalledOrcaAgents({ run })).agents, [
    { id: 'codex', name: 'Codex CLI', default: true, managed: true },
    { id: 'custom', name: 'Custom', default: false, managed: false },
  ]);
  await readInstalledOrcaAgents({ run, worktreeIdentity: 'wt2:fixture' });
  assert.deepEqual(selectors, [undefined, 'identity:wt2:fixture']);
  assert.equal((await readInstalledOrcaAgents({ run: () => { throw Error('offline'); } })).status, 'unavailable');
  assert.equal((await readInstalledOrcaAgents({ run: () => envelope({ agents: [{id: '--', name: ''}] }) })).status, 'unavailable');

  let probes = 0;
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  let result = { origin: 'live-session', models: [desktopModel, {id: '-unsafe'}, {id: desktopModel.id}, {
    id: 'chat', efforts: [{value: 'ultracode'}, {value: 'medium'}, {value: 'medium'}, {value: '"bad'}],
    chatEfforts: [{value: 'medium'}, {value: 'turbo', label: ' 快 '}], defaultEffort: '',
  }]};
  class RuntimeClient {
    call(method, params) {
      assert.equal(method, 'agentSession.modelCatalog');
      assert.deepEqual(params, { agent: 'claude', waitForListing: true, worktree: 'path:/fixture' });
      probes++;
      return { result };
    }
  }
  const options = { loadRuntimeClient: () => RuntimeClient, worktreePath: '/fixture', cache: new Map(), ttlMs: 100 };
  const read = (more = {}) => readOrcaModelCatalog(undefined, 'claude', { ...options, ...more });
  const first = await read();
  assert.deepEqual(first.models[0], desktopModel);
  assert.equal(first.models.length, 2);
  assert.deepEqual(effortsForRole(first.models[1], 'observer', 'claude').map(item => item.value), ['medium']);
  assert.deepEqual(effortsForRole(first.models[1], 'review').map(item => item.value), ['medium', 'ultracode', 'turbo']);
  assert.equal(first.models[1].defaultEffort, null);
  assert.deepEqual(await read(), first);
  assert.equal(probes, 1);
  now++;
  const refreshed = await read({ refresh: true });
  assert.notEqual(refreshed.fetchedAt, first.fetchedAt);
  assert.deepEqual(await read(), refreshed);
  assert.equal(probes, 2);
  now -= 10;
  assert.notEqual((await read()).fetchedAt, refreshed.fetchedAt);
  assert.equal(probes, 3);
  now += 100;
  result = { ...result, origin: 'unknown' };
  assert.deepEqual(await read(), { agent: 'claude', source: 'unavailable', models: [], fetchedAt: null });
  assert.equal(probes, 4);
  assert.equal((await read({ loadRuntimeClient: () => { throw Error('offline'); } })).source, 'unavailable');
  const provider = { listInstalledAgents() { throw Error('offline'); }, listModels() { throw Error('offline'); } };
  assert.ok((await agentCatalog({ provider })).agents.every(item => item.installed === null));
  assert.equal((await listRoleAgentModels({ provider, agent: 'codex', role: 'worker' })).source, 'unavailable');
});

test('an older Orca probe cannot overwrite a forced refresh that finishes first', async () => {
  const old = Promise.withResolvers();
  const newer = Promise.withResolvers();
  const clients = [old, newer];
  class RuntimeClient {
    call() {
      const probe = clients.shift();
      assert.ok(probe, 'a cached read should not start a third probe');
      return probe.promise;
    }
  }
  const options = {loadRuntimeClient: () => RuntimeClient, cache: new Map()};
  const olderRead = readOrcaModelCatalog(undefined, 'claude', options);
  const refresh = readOrcaModelCatalog(undefined, 'claude', {...options, refresh: true});
  const result = id => ({result: {origin: 'probe', models: [{id}]}});
  newer.resolve(result('new-model'));
  assert.equal((await refresh).models[0].id, 'new-model');
  old.resolve(result('old-model'));
  assert.equal((await olderRead).models[0].id, 'old-model');
  assert.equal((await readOrcaModelCatalog(undefined, 'claude', options)).models[0].id, 'new-model');
});

test('a custom clock neither reads nor writes the shared Orca cache', async t => {
  const filename = path.join(await tempDir(t), 'runtime.cjs');
  await writeFile(filename, `
let attempts = 0;
exports.RuntimeClient = class {
  call() { return {result: {origin: 'probe', models: [{id: 'probe-' + ++attempts}]}}; }
};
`);
  const prior = process.env.XIESHU_ORCA_RUNTIME_CLIENT;
  process.env.XIESHU_ORCA_RUNTIME_CLIENT = filename;
  t.after(() => {
    if (prior === undefined) delete process.env.XIESHU_ORCA_RUNTIME_CLIENT;
    else process.env.XIESHU_ORCA_RUNTIME_CLIENT = prior;
    clearAgentModelCache();
  });
  assert.equal((await readOrcaModelCatalog()).models[0].id, 'probe-1');
  assert.equal((await readOrcaModelCatalog(undefined, 'claude', {now: () => 1})).models[0].id, 'probe-2');
  assert.equal((await readOrcaModelCatalog()).models[0].id, 'probe-1');
});

test('old databases and legacy review settings read safely, and review writes mirror both ways', async t => {
  const filename = path.join(await tempDir(t), 'registry.sqlite');
  let registry = openProjectStore(filename);
  registry.put({ profile: { repository }, state: 'active' });
  registry.putFlowPlugin({ id: 'issue-review', scope: repoScope, enabled: false, model: 'legacy' });
  registry.pruneChanges(0);
  registry.close();
  const db = new DatabaseSync(filename);
  db.exec('DROP TABLE agent_profiles');
  db.close();
  registry = openProjectStore(filename, { readOnly: true });
  assert.equal(registry.agentProfile(repoScope, 'review'), null);
  assert.deepEqual(registry.agentProfiles(repoScope), []);
  assert.deepEqual(registry.readChanges({ repository }).snapshot.agentProfiles, []);
  assert.deepEqual(issueReviewSettings(registry, repository), { agent: 'claude', model: 'legacy' });
  registry.close();

  const getReview = async () => (await listAgentProfiles({ filename, repository })).profiles.find(row => row.role === 'review');
  assert.equal((await getReview()).effective.source, 'legacy-flow-plugin');
  await setAgentProfile({ role: 'default', agent: 'claude', model: 'org-default' }, { filename });
  await setIssueReviewSettings({ agent: 'codex', model: 'new-review', effort: 'high' }, { filename, repository });
  assert.equal((await getReview()).override.effort, 'high');
  registry = openProjectStore(filename);
  registry.putFlowPlugin({ ...registry.flowPlugin('issue-review', repoScope), agent: 'claude', model: 'stale-mirror' });
  registry.close();
  const diverged = await getReview();
  assert.equal(diverged.effective.source, 'repository');
  assert.equal(diverged.effective.agent, 'codex');
  assert.equal(diverged.effective.model, 'new-review');
  assert.deepEqual((await listFlowPlugins({ filename, repository })).plugins.find(row => row.id === 'issue-review').settings,
    { agent: 'codex', model: 'new-review', effort: 'high' });
  await setAgentProfile({ role: 'review', repository, effort: 'medium' }, { filename, now: () => at });
  registry = openProjectStore(filename, { readOnly: true });
  assert.deepEqual(registry.flowPlugin('issue-review', repoScope),
    { id: 'issue-review', scope: repoScope, enabled: false, agent: 'codex', model: 'new-review', effort: 'medium', updatedAt: at });
  registry.close();
  await resetAgentProfile({ role: 'review', repository }, { filename });
  const listed = (await listFlowPlugins({ filename, repository })).plugins.find(row => row.id === 'issue-review');
  assert.equal(listed.enabled, false);
  assert.deepEqual(listed.settings, { agent: 'claude', model: 'org-default' });
  assert.equal((await getReview()).override, null);
  assert.equal((await getReview()).effective.source, 'global-default');
  await assert.rejects(setAgentProfile({ role: 'review', repository: otherRepository, agent: 'codex' }, { filename }),
    {code: 'repository-not-registered'});
  const reopened = new DatabaseSync(filename, {readOnly: true});
  assert.equal(reopened.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  assert.deepEqual(JSON.parse(reopened.prepare("SELECT data FROM flow_plugins WHERE id='issue-review' AND scope=?")
    .get(repoScope).data), { id: 'issue-review', scope: repoScope, enabled: false, updatedAt: listed.updatedAt });
  reopened.close();
});

test('project agents CLI and its independent 4330 server use the same registry', async t => {
  const directory = await tempDir(t);
  const filename = path.join(directory, 'registry.sqlite');
  const source = path.join(directory, 'source');
  await exec('git', ['init', '--quiet', source]);
  await exec('git', ['remote', 'add', 'origin', 'https://github.com/' + repository + '.git'], { cwd: source });
  const store = openProjectStore(filename);
  store.put({ profile: { repository }, state: 'active' });
  t.after(() => store.close());
  const orca = path.join(directory, 'orca.cjs');
  await writeFile(orca, '#!/usr/bin/env node\n' +
    'const [group, action] = process.argv.slice(2);\n' +
    'const repos = ' + JSON.stringify([{id: 'source', kind: 'git', path: source,
      gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}}]) + ';\n' +
    'const result = group === "repo" && action === "list" ? {repos} : {agents: [{id:"codex",name:"Codex"}]};\n' +
    'console.log(JSON.stringify({ok: true, result}));\n', {mode: 0o700});
  const runtime = path.join(directory, 'runtime.cjs');
  await writeFile(runtime, 'exports.RuntimeClient = class { call() { return {result: {origin: "probe", models: ' +
    JSON.stringify([desktopModel]) + '}}; } };\n');
  const env = { ...process.env, XIESHU_PROJECT_STATE: filename, ORCA_CLI_COMMAND: orca, XIESHU_ORCA_RUNTIME_CLIENT: runtime,
    XIESHU_COMMUNICATION_HOME: directory, XIESHU_ORCA_AGENT: 'claude' };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, ['bin/project.mjs', ...args], { cwd: root, env })).stdout);
  const agents = (...args) => cli('agents', ...args);
  assert.deepEqual((await agents('catalog')).agents.map(a => [a.id, a.installed]),
    [['claude', false], ['codex', true], ['antigravity', false]]);
  const models = await agents('models', '--agent', 'claude', '--repository', repository, '--role', 'review', '--refresh');
  assert.deepEqual(models.models[0].efforts.map(row => row.value), ['medium', 'high', 'ultracode']);
  assert.equal((await agents('list')).scope, 'global');
  await agents('configure', 'default', '--agent', 'codex');
  const scoped = ['--repository', repository];
  for (const effort of ['turbo', 'ultracode']) {
    await assert.rejects(agents('configure', 'observer', ...scoped, '--model', 'local-cli', '--effort', effort), /不支持思维强度/);
  }
  const draft = await agents('configure', 'worker', ...scoped, '--model', 'custom/model', '--effort', 'high');
  assert.deepEqual([draft.override.agent, draft.override.model, draft.override.effort], ['codex', 'custom/model', 'high']);
  const review = await cli('flow-plugins', 'configure', 'issue-review', ...scoped, '--model', 'reviewer', '--effort', 'medium');
  assert.deepEqual(review.settings, {agent: 'codex', model: 'reviewer', effort: 'medium'});
  const reset = await agents('reset', 'worker', ...scoped);
  assert.deepEqual([reset.override, reset.effective.source], [null, 'global-default']);
  await assert.rejects(agents('reset', 'worker', '--agent', 'claude'), /项目管理/);

  const child = spawn(process.execPath, ['bin/project.mjs', 'communication', 'serve', '--port', '0'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const lines = createInterface({input: child.stdout});
  const [line] = await once(lines, 'line', {signal: AbortSignal.timeout(10_000)});
  lines.close();
  child.stdout.resume();
  const {url} = JSON.parse(line);
  const {file} = grantAccess(store, {role: 'workbench', repository, api: url, env});
  const {token} = JSON.parse(await readFile(file, 'utf8'));
  const listed = await fetch(url + '/v1/agents/profiles?repository=' + repository, {
    headers: {authorization: 'Bearer ' + token},
  });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).profiles.find(entry => entry.role === 'review').effective.effort, 'medium');
});

async function controlFixture(t) {
  const directory = await tempDir(t);
  const filename = path.join(directory, 'registry.sqlite');
  const store = openProjectStore(filename);
  store.put({ profile: { repository }, state: 'active' });
  store.put({ profile: { repository: otherRepository }, state: 'active' });
  const service = communicationService(store);
  const thread = service.bind({ repository, issue: 14, session: sessionId });
  const calls = [];
  const provider = {
    listInstalledAgents: () => ({status: 'available', agents: [{id: 'claude', name: 'Claude', managed: true}]}),
    listModels: (repo, agent, {refresh}) => {
      calls.push({repo, agent, refresh});
      const model = {...desktopModel, efforts: [...desktopModel.efforts, {value: 'turbo'}, {value: 'ultra'}], defaultEffort: 'turbo'};
      return {agent, source: 'orca', models: [model], fetchedAt: at};
    },
  };
  const control = await listenCommunication(service, {
    port: 0,
    workbenchCommands: workbenchCommands(store),
    agentProfiles: {
      catalog: query => agentCatalog({...query, store, provider}),
      models: query => listRoleAgentModels({...query, store, provider}),
      profiles: query => listAgentProfiles({...query, store, env: {}}),
    },
  });
  t.after(async () => { await control.close(); store.close(); });
  async function credential(role, repos = [repository], scope = {}) {
    const env = { XIESHU_COMMUNICATION_HOME: path.join(directory, role + '-' + repos.join().replaceAll('/', '-')) };
    let file;
    for (const repo of repos) ({file} = grantAccess(store, {role, repository: repo, env, api: control.url, ...scope}));
    return {file, token: JSON.parse(await readFile(file, 'utf8')).token};
  }
  const request = (route, token, {payload, headers = {}} = {}) => fetch(control.url + '/v1/' + route, {
    ...(payload && {method: 'POST', body: JSON.stringify(payload)}),
    headers: { ...(token && {authorization: 'Bearer ' + token}), ...(payload && {'content-type': 'application/json'}), ...headers },
  });
  return {store, control, thread, credential, request, calls, filename};
}

test('4330 authorizes profile reads and commits idempotent scoped writes with changes and receipts', async t => {
  const {store, thread, credential, request, calls, filename} = await controlFixture(t);
  const limited = (await credential('workbench')).token;
  const operator = (await credential('operator', [repository, otherRepository])).token;
  const reader = (await credential('reader')).token;
  const agent = (await credential('agent', [repository], {session: sessionId, threadId: thread.threadId})).token;
  const route = 'agents/profiles';
  const repoQuery = '?repository=' + repository;
  for (const name of ['catalog', 'models', 'profiles']) {
    const global = 'agents/' + name + (name === 'models' ? '?agent=claude' : '');
    const scoped = 'agents/' + name + repoQuery + (name === 'models' ? '&agent=claude' : '');
    assert.equal((await request(scoped)).status, 401);
    assert.equal((await request(scoped, reader)).status, 403);
    assert.equal((await request(scoped, agent, {headers: {'x-xieshu-session': sessionId}})).status, 403);
    assert.equal((await request(global, limited)).status, 403);
    assert.equal((await request(global, operator)).status, 200);
    assert.equal((await request(scoped, limited)).status, 200);
    assert.equal((await request(scoped.replace(repository, otherRepository), limited)).status, 403);
    assert.equal((await request(scoped.replace(repository, 'acme/missing'), operator)).status, 403);
    assert.equal((await request(scoped.replace(repository, 'invalid'), operator)).status, 400);
    assert.equal((await request(scoped, limited, {headers: {origin: 'http://127.0.0.1:4328'}})).status, 403);
  }
  const observerModels = await request('agents/models' + repoQuery + '&agent=claude&role=observer&refresh=1', limited);
  const [claudeModel] = (await observerModels.json()).models;
  assert.deepEqual(claudeModel.efforts.map(item => item.value), ['medium', 'high']);
  assert.deepEqual(claudeModel.chatEfforts, []);
  assert.equal(claudeModel.defaultEffort, null);
  assert.deepEqual(calls.at(-1), {repo: repository, agent: 'claude', refresh: true});
  const codexModels = await request('agents/models' + repoQuery + '&agent=codex&role=observer', limited);
  assert.deepEqual((await codexModels.json()).models[0].efforts.map(item => item.value), ['medium', 'high', 'ultra']);
  assert.equal((await request('agents/models' + repoQuery + '&agent=claude&refresh=0', limited)).status, 400);
  assert.equal((await request('agents/models' + repoQuery + '&agent=antigravity&role=observer', limited)).status, 422);
  const before = store.readChanges().watermark;

  const review = {scope: repoScope, repository, role: 'review', agent: 'codex', model: 'reviewer', effort: 'high', operationKey: 'review'};
  const post = (payload, token = limited) => request(route, token, {payload});
  for (const effort of ['turbo', 'ultracode']) {
    const refused = await post({...review, role: 'observer', effort, operationKey: 'observer-' + effort});
    assert.equal(refused.status, 422);
    assert.equal((await refused.json()).code, 'invalid-agent-effort');
  }
  assert.equal((await post(review, reader)).status, 403);
  assert.equal((await post({...review, operationKey: undefined})).status, 400);
  assert.equal((await post({...review, scope: 'global'})).status, 422);
  assert.equal((await post({role: 'worker', scope: 'global', agent: 'codex', operationKey: 'global'})).status, 403);
  const first = await post(review);
  assert.equal(first.status, 200);
  const receipt = await first.json();
  assert.equal(receipt.effective.effort, 'high');
  assert.deepEqual(await (await post({...review, repository: 'ACME/DEMO'})).json(), receipt);
  const conflict = await post({...review, effort: 'medium'});
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'idempotency-payload-mismatch');
  assert.deepEqual(issueReviewSettings(store, repository), { agent: 'codex', model: 'reviewer', effort: 'high' });

  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_agent_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.equal((await post({...review, effort: 'medium', operationKey: 'rollback'})).status, 500);
  assert.equal(store.agentProfile(repoScope, 'review').effort, 'high');
  assert.equal(store.flowPlugin('issue-review', repoScope).effort, 'high');
  db.exec('DROP TRIGGER reject_agent_receipt');

  const threadProfile = { scope: 'thread:' + thread.threadId, repository, role: 'observer', agent: 'claude', operationKey: 'thread' };
  assert.equal((await post({...threadProfile, repository: otherRepository}, operator)).status, 422);
  assert.equal((await post(threadProfile)).status, 200);
  assert.equal((await post({role: 'review', agent: 'claude', operationKey: 'global'}, operator)).status, 200);
  const reset = {scope: repoScope, repository, role: 'review', reset: true, operationKey: 'inherit'};
  const resetReceipt = await (await post(reset)).json();
  assert.deepEqual([resetReceipt.override, resetReceipt.effective.source], [null, 'global']);
  assert.deepEqual(await (await post(reset)).json(), resetReceipt);
  const patch = await request('flow-plugins/configure', limited,
    {payload: {id: 'issue-review', repository, model: 'legacy-api', effort: 'medium', operationKey: 'legacy-api'}});
  assert.equal(patch.status, 200);
  assert.equal(store.agentProfile(repoScope, 'review').effort, 'medium');
  const changes = store.readChanges({afterSeq: before}).events.filter(item => item.entityKind === 'agent-profile');
  assert.deepEqual(changes.map(item => [item.repository, item.threadId, item.eventType]), [
    [repository, null, 'agent-profile.created'],
    [repository, thread.threadId, 'agent-profile.created'],
    ['global', null, 'agent-profile.created'],
    [repository, null, 'agent-profile.deleted'],
    [repository, null, 'agent-profile.created'],
  ]);
  store.pruneChanges(0);
  const snapshot = store.readChanges({repository, threadId: thread.threadId}).snapshot;
  assert.deepEqual(snapshot.agentProfiles.map(row => row.scope), [threadProfile.scope]);
});

test('agent profiles DSH bundle serves assets and proxies only allowed routes and same-origin writes', async t => {
  const {store, control, credential} = await controlFixture(t);
  const workbench = await credential('workbench', [repository, otherRepository]);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  const origin = ctx.webServer.getOrigin();
  const mount = origin + '/xieshu/agents/';
  assert.equal((await fetch(mount)).status, 404);
  const config = {api: control.url, credentialFile: workbench.file};
  const instance = await ctx.plugin(agentProfilesPage, config);
  const page = await fetch(mount);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>Agent 配置<\/h1>/);
  assert.match(html, /href="\/xieshu\/agents\/" aria-current="page"/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  for (const path of ['agents.js', 'agents.css', 'shell.css']) {
    const response = await fetch(mount + path);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).length > 100);
  }
  assert.equal((await fetch(mount + 'api/service')).status, 200);
  assert.equal((await fetch(mount + 'api/agents/catalog')).status, 200);
  assert.equal((await fetch(mount + 'api/agents/models?agent=claude')).status, 200);
  const profiles = mount + 'api/agents/profiles';
  assert.equal((await fetch(profiles)).status, 200);
  assert.equal((await fetch(profiles, {method: 'HEAD'})).status, 200);
  const invalid = await fetch(profiles, {method: 'DELETE'});
  assert.equal(invalid.status, 405);
  assert.equal(invalid.headers.get('allow'), 'GET, POST');
  assert.equal((await fetch(mount + 'api/threads')).status, 404);
  const payload = {role: 'review', agent: 'claude', model: 'ui-model', effort: 'ultracode', operationKey: 'from-workbench'};
  const write = (headers = {}) => fetch(profiles, {
    method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(payload),
  });
  assert.equal((await write()).status, 403);
  assert.equal((await write({Origin: 'http://example.invalid'})).status, 403);
  assert.equal((await write({Origin: origin})).status, 200);
  await instance.dispose();
  assert.equal((await fetch(profiles)).status, 404);
  assert.equal(store.agentProfile('global', 'review').effort, 'ultracode');
  await ctx.plugin(agentProfilesPage, config);
  assert.equal((await fetch(profiles)).status, 200);
});

test('disposing the DSH bundle releases an upstream read in progress', {timeout: 10_000}, async t => {
  const directory = await tempDir(t);
  const started = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const upstream = createServer((_req, res) => {
    res.on('close', disconnected.resolve);
    res.writeHead(200, {'content-type': 'application/json'});
    res.write('{');
    started.resolve();
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const api = 'http://127.0.0.1:' + upstream.address().port;
  const credentialFile = path.join(directory, 'workbench.json');
  await writeFile(credentialFile, JSON.stringify({api, token: 'fixture'}));
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  const page = await ctx.plugin(agentProfilesPage, {api, credentialFile});
  const url = ctx.webServer.getOrigin() + '/xieshu/agents/api/agents/models?agent=claude';
  const request = fetch(url, {signal: AbortSignal.timeout(5_000)});
  await started.promise;
  await page.dispose();
  assert.equal((await request).status, 503);
  await disconnected.promise;
  assert.equal((await fetch(url)).status, 404);
});

test('native worker-start sends frozen model and effort and rejects effort without model before invoking Orca', async () => {
  const target = {repoId: 'fixture', path: '/fixture', id: 'fixture::/fixture', identity: 'wt2:fixture'};
  const intent = {operationKey: 'k', brief: 'frozen worker brief', target, agent: 'codex', model: 'worker-model', effort: 'high'};
  let sends = 0;
  const run = async (_program, args) => {
    sends++;
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'worker-start']);
    assert.deepEqual(['--agent', '--model', '--effort'].map(name => flag(args, name)), ['codex', 'worker-model', 'high']);
    assert.equal(await readFile(flag(args, '--spec-file'), 'utf8'), intent.brief);
    return envelope({runId: 'run_a', taskId: 'task_a', dispatchId: 'ctx_a'});
  };
  await assert.rejects(startOrcaWorker({...intent, model: null}, run), /必须指定模型/);
  assert.equal(sends, 0);
  assert.deepEqual(await startOrcaWorker(intent, run), {runId: 'run_a', taskId: 'task_a', dispatchId: 'ctx_a'});
  assert.equal(sends, 1);
});

test('workspace writer reconciles a lost receipt using the original Agent after the environment changes', async t => {
  const cwd = await tempDir(t);
  await exec('git', ['init', '--quiet'], {cwd});
  const tree = {id: 'fixture::' + cwd, identity: {key: 'wt2:local:fixture'}};
  const target = {repo: {path: cwd}, tree,
    resource: {repository, workspaceIdentity: tree.identity.key, gitDir: path.join(cwd, '.git')}};
  const prompt = 'frozen chat brief';
  const owner = {workflowId: 'issue-fixture', sliceId: 'delivery', operationId: 'writer-operation'};
  const profile = {agent: 'codex', model: 'writer-model', effort: 'high'};
  const configured = process.env.XIESHU_ORCA_AGENT;
  t.after(() => {
    if (configured === undefined) delete process.env.XIESHU_ORCA_AGENT;
    else process.env.XIESHU_ORCA_AGENT = configured;
  });
  let attempts = 0;
  const run = async (_program, args) => {
    const agent = {kind: 'chat', agent: profile.agent, worktreeId: tree.id, orcaSessionId: sessionId};
    switch (args[1]) {
      case 'list': return envelope({agents: attempts ? [agent] : []});
      case 'launch':
        attempts++;
        assert.deepEqual(['--agent', '--model', '--effort'].map(name => flag(args, name)), ['codex', 'writer-model', 'high']);
        throw Error('lost receipt');
      case 'show': return envelope({orcaSessionId: sessionId, places: [{worktreeId: tree.id}]});
      case 'read': return envelope({...agent, entries: [{kind: 'message', role: 'user', text: prompt}]});
      default: assert.fail('Unexpected command: ' + args.join(' '));
    }
  };
  const launched = await startWorkspaceWriter(target, owner, prompt, run, profile);
  assert.equal(launched.status, 'pending');
  assert.equal(launched.holder.launchState, 'attempted');
  process.env.XIESHU_ORCA_AGENT = 'antigravity';
  const recovered = await startWorkspaceWriter(target, owner, prompt, run, profile);
  assert.equal(recovered.holder.sessionId, sessionId);
  assert.equal(recovered.confirmationSource, 'orca-workspace-session-readback');
  assert.equal(attempts, 1);
});

test('managed slice and governance reservations retain their role settings across re-admission', async t => {
  const filename = path.join(await tempDir(t), 'registry.sqlite');
  const profile = {repository, baseBranch: 'main', workflow: 'checks.yml', job: 'checks', allowedPaths: ['src/module.mjs']};
  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({profile, state: 'active', onboardPlan: 'original'});
  for (const [role, type] of [['slice', 'parallelSliceCollection'], ['governance', 'documentGovernance']]) {
    const initial = {agent: 'codex', model: role + '-model', effort: 'high'};
    await setAgentProfile({repository, role, ...initial}, {filename});
    const admit = id => admitProjectTask(profile, {id, workflowId: id, type}, {filename, health: () => ({checks: []})});
    assert.deepEqual((await admit(role)).agentProfile, initial);
    const updated = {agent: 'claude', model: role + '-model-new', effort: 'medium'};
    await setAgentProfile({repository, role, ...updated}, {filename});
    assert.deepEqual((await admit(role)).agentProfile, initial);
    assert.deepEqual((await admit(role + '-new')).agentProfile, updated);
    assert.deepEqual(store.operation(repository, role).managed.agentProfile, initial);
  }
});
