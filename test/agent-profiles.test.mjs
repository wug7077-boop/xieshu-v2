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
import { admitProjectTask } from '../src/control/project-admission.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { workbenchCommands } from '../src/control/workbench-commands.mjs';
import {
  AGENT_ROLE_CATALOG, MANAGED_AGENT_IDS, effortsForRole, isAgentEffort, isAgentModelId, managedAgentInfo,
  normalizeAgentProfilePatch, normalizeModelCatalogEntry, resolveAgentProfile,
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
  assert.deepEqual(AGENT_ROLE_CATALOG.map(r => r.id), ['default', 'lead', 'delivery', 'review', 'investigation', 'observer']);
  assert.equal(managedAgentInfo('antigravity').supportsPreToolGuard, true);
  assert.equal(managedAgentInfo('antigravity').supportsObserverCli, true);
  assert.deepEqual(AGENT_ROLE_CATALOG.find(role => role.id === 'lead').allowedAgents, MANAGED_AGENT_IDS);
  assert.deepEqual(AGENT_ROLE_CATALOG.find(role => role.id === 'observer').allowedAgents, MANAGED_AGENT_IDS);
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
  assert.equal(patch({ agent: 'antigravity', role: 'lead', model: 'agy-lead', effort: 'medium' }).agent, 'antigravity');
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(patch({ agent: 'antigravity', role: 'observer', model: 'agy-obs', effort }).effort, effort);
  }
  for (const [input, options, code] of [
    [{role: 'unknown', agent: 'claude'}, {}, 'invalid-agent-role'],
    [{agent: 'claude'}, {scope: 'thread:thread-id'}, 'invalid-agent-scope'],
    [{agent: 'claude'}, {scope: 'repository:'}, 'invalid-agent-scope'],
    [{}, {}, 'invalid-agent-profile'],
    [{agent: 'future'}, {}, 'invalid-agent-type'],
    [{agent: 'future', role: 'lead'}, {}, 'invalid-agent-type'],
    [{agent: 'future', role: 'observer'}, {}, 'invalid-agent-type'],
    [{model: 'only-model'}, {inheritedAgent: null}, 'invalid-agent-type'],
    [{model: '-flag'}, {}, 'invalid-agent-model'],
    [{model: 'model id'}, {}, 'invalid-agent-model'],
    [{model: false}, {}, 'invalid-agent-profile'],
    [{effort: 'high'}, {}, 'effort-requires-model'],
    [{model: 'chat', effort: 'high"\nkey'}, {}, 'invalid-agent-effort'],
    ...['turbo', 'ultracode', 'ultra'].map(effort => [{model: 'chat', effort, role: 'observer'}, {}, 'invalid-agent-effort']),
    ...['turbo', 'ultracode', 'ultra', 'none'].map(effort => [{agent: 'antigravity', model: 'agy-obs', effort, role: 'observer'}, {}, 'invalid-agent-effort']),
  ]) assert.throws(() => patch(input, options), {status: 422, code});
  assert.equal(patch({agent: 'codex', model: 'observer', effort: 'ultra', role: 'observer'}).effort, 'ultra');
  assert.equal(isAgentModelId('x'.repeat(129)), false);
  assert.equal(isAgentModelId('model\u200bhidden'), false);
  assert.equal(isAgentEffort('x_high-2'), true);
  assert.equal(isAgentEffort('x'.repeat(33)), false);
});

test('registry retires only obsolete profile keys once and rejects their reuse', async t => {
  const filename = path.join(await tempDir(t), 'registry.sqlite');
  const retired = ['worker', 'acceptance', 'slice', 'governance'];
  const current = AGENT_ROLE_CATALOG.map(({id: role}) => ({scope: repoScope, role, agent: 'codex'}));
  const original = openProjectStore(filename);
  for (const record of current) original.putAgentProfile(record);
  original.close();
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  const insert = db.prepare('INSERT INTO agent_profiles VALUES (?,?,?)');
  for (const role of retired) {
    for (const scope of ['global', repoScope]) {
      insert.run(scope, role, JSON.stringify({scope, role, agent: 'claude'}));
    }
    assert.throws(() => resolveAgentProfile({role}), {code: 'invalid-agent-role'});
    await assert.rejects(setAgentProfile({role, agent: 'claude'}, {filename}), {code: 'invalid-agent-role'});
  }
  const read = openProjectStore(filename, {readOnly: true});
  assert.equal(read.agentProfiles().length, current.length + 8);
  read.close();
  const events = () => db.prepare("SELECT count(*) AS n FROM change_stream WHERE event_type='agent-profile.deleted'").get().n;
  for (let i = 0; i < 2; i++) {
    const store = openProjectStore(filename);
    try {
      assert.deepEqual(store.agentProfiles(), [...current].sort((a,b) => a.role.localeCompare(b.role)));
      assert.equal(events(), 8);
      assert.throws(() => store.putAgentProfile({scope: 'global', role: 'worker', agent: 'claude'}), {code: 'invalid-agent-role'});
    } finally { store.close(); }
  }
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
  const agyDefault = {role: 'lead', repository, records: [row(repoScope, 'default', 'agy-model', 'antigravity')]};
  assert.deepEqual(
    [resolveAgentProfile(agyDefault).source, resolveAgentProfile(agyDefault).agent, resolveAgentProfile(agyDefault).model],
    ['repository-default', 'antigravity', 'agy-model'],
  );
  const envFallback = {role: 'lead', repository, records: []};
  assert.equal(resolveAgentProfile({...envFallback, envAgent: '  antigravity  '}).source, 'env');
  assert.equal(resolveAgentProfile({...envFallback, envAgent: 'antigravity'}).agent, 'antigravity');
  assert.equal(resolveAgentProfile({...envFallback, envAgent: 'codex'}).agent, 'codex');
  assert.equal(resolveAgentProfile({...envFallback, envAgent: 'unknown'}).agent, 'claude');
  assert.throws(() => resolveAgentProfile({...envFallback, envAgent: 'unknown', strictEnv: true}), /不支持的 Orca/);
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
  let result = { agent: 'claude', origin: 'live-session', models: [desktopModel, {id: '-unsafe'}, {id: desktopModel.id}, {
    id: 'chat', efforts: [{value: 'ultracode'}, {value: 'medium'}, {value: 'medium'}, {value: '"bad'}],
    chatEfforts: [{value: 'medium'}, {value: 'turbo', label: ' 快 '}], defaultEffort: '',
  }]};
  const modelRun = async (_program, args, _cwd, opts) => {
    assert.deepEqual(args, ['agent', 'models', '--agent', 'claude', '--worktree', 'path:/fixture', '--json', '--environment', 'local']);
    assert.equal(opts.timeout, 10_000);
    probes++;
    return envelope(result);
  };
  const options = { run: modelRun, worktreePath: '/fixture', cache: new Map() };
  const read = (more = {}) => readOrcaModelCatalog(undefined, 'claude', { ...options, ...more });
  const first = await read();
  assert.deepEqual(first.models[0], desktopModel);
  assert.equal(first.models.length, 2);
  assert.deepEqual(effortsForRole(first.models[1], 'observer', 'claude').map(item => item.value), ['medium']);
  assert.deepEqual(effortsForRole(first.models[1], 'review').map(item => item.value), ['medium', 'ultracode', 'turbo']);
  assert.equal(first.models[1].defaultEffort, null);
  now += 19_999;
  assert.deepEqual(await read(), first);
  assert.equal(probes, 1);
  now += 1;
  const expired = await read();
  assert.notEqual(expired.fetchedAt, first.fetchedAt);
  assert.equal(probes, 2);
  now++;
  const refreshed = await read({ refresh: true });
  assert.notEqual(refreshed.fetchedAt, expired.fetchedAt);
  assert.deepEqual(await read(), refreshed);
  assert.equal(probes, 3);
  now -= 10;
  assert.notEqual((await read()).fetchedAt, refreshed.fetchedAt);
  assert.equal(probes, 4);
  now += 20_000;
  result = { ...result, origin: 'saved-only' };
  assert.deepEqual(await read(), { agent: 'claude', source: 'unavailable', models: [], fetchedAt: null });
  assert.equal(probes, 5);
  result = { ...result, origin: 'unknown' };
  assert.deepEqual(await read(), { agent: 'claude', source: 'unavailable', models: [], fetchedAt: null });
  assert.equal(probes, 6);
  assert.equal((await read({ run: () => { throw Error('offline'); } })).source, 'unavailable');

  // Cache entries stay isolated across repositories, worktrees, agents and CLI targets.
  const shared = new Map();
  let scopedProbes = 0;
  const scopedRun = async (program, args, cwd) => {
    if (program === 'git') return 'https://github.com/' + (cwd === '/repo-a' ? repository : otherRepository) + '.git';
    if (args[0] === 'repo' && args[1] === 'list') {
      return envelope({
        repos: [
          { id: 'a', kind: 'git', path: '/repo-a', gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repository } },
          { id: 'b', kind: 'git', path: '/repo-b', gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + otherRepository } },
        ],
      });
    }
    assert.deepEqual(args.slice(0, 2), ['agent', 'models']);
    scopedProbes++;
    const selectedAgent = flag(args, '--agent');
    const selectedWorktree = flag(args, '--worktree') ?? 'host';
    return envelope({
      agent: selectedAgent,
      origin: 'probe',
      models: [{ id: `${selectedAgent}/${selectedWorktree.replace(/^path:\//, '')}-${scopedProbes}` }],
    });
  };
  const repoA1 = await readOrcaModelCatalog(repository, 'claude', { run: scopedRun, cache: shared });
  const repoA2 = await readOrcaModelCatalog('ACME/Demo', 'claude', { run: scopedRun, cache: shared });
  const repoB = await readOrcaModelCatalog(otherRepository, 'claude', { run: scopedRun, cache: shared });
  const repoACodex = await readOrcaModelCatalog(repository, 'codex', { run: scopedRun, cache: shared });
  const wtA = await readOrcaModelCatalog(undefined, 'claude', { run: scopedRun, worktreePath: '/wt-a', cache: shared });
  const wtB = await readOrcaModelCatalog(undefined, 'claude', { run: scopedRun, worktreePath: '/wt-b', cache: shared });
  const idA = await readOrcaModelCatalog(undefined, 'claude', { run: scopedRun, worktreeIdentity: 'wt2:local:a', cache: shared });
  const idA2 = await readOrcaModelCatalog(undefined, 'claude', { run: scopedRun, worktreeIdentity: 'wt2:local:a', cache: shared });
  const idB = await readOrcaModelCatalog(undefined, 'claude', { run: scopedRun, worktreeIdentity: 'wt2:local:b', cache: shared });
  const host = await readOrcaModelCatalog(undefined, 'claude', { run: scopedRun, cache: shared });
  const altCli = await readOrcaModelCatalog(undefined, 'claude', {
    run: scopedRun, worktreePath: '/wt-a', env: { ORCA_CLI_COMMAND: '/alt/orca' }, cache: shared,
  });
  assert.deepEqual(repoA2, repoA1);
  assert.deepEqual(idA2, idA);
  assert.notEqual(repoB.models[0].id, repoA1.models[0].id);
  assert.notEqual(repoACodex.models[0].id, repoA1.models[0].id);
  assert.notEqual(wtB.models[0].id, wtA.models[0].id);
  assert.notEqual(idB.models[0].id, idA.models[0].id);
  assert.notEqual(host.models[0].id, idA.models[0].id);
  assert.notEqual(altCli.models[0].id, wtA.models[0].id);
  assert.equal(scopedProbes, 9);

  const provider = { listInstalledAgents() { throw Error('offline'); }, listModels() { throw Error('offline'); } };
  assert.ok((await agentCatalog({ provider })).agents.every(item => item.installed === null));
  assert.equal((await listRoleAgentModels({ provider, agent: 'codex', role: 'lead' })).source, 'unavailable');
});

test('an older Orca probe cannot overwrite a forced refresh that finishes first', async () => {
  const old = Promise.withResolvers();
  const newer = Promise.withResolvers();
  const calls = [old, newer];
  const run = async (_program, args) => {
    assert.deepEqual(args, ['agent', 'models', '--agent', 'claude', '--json', '--environment', 'local']);
    const probe = calls.shift();
    assert.ok(probe, 'a cached read should not start a third probe');
    return probe.promise;
  };
  const options = { run, cache: new Map() };
  const olderRead = readOrcaModelCatalog(undefined, 'claude', options);
  const refresh = readOrcaModelCatalog(undefined, 'claude', { ...options, refresh: true });
  const reply = id => envelope({ agent: 'claude', origin: 'probe', models: [{ id }] });
  newer.resolve(reply('new-model'));
  assert.equal((await refresh).models[0].id, 'new-model');
  old.resolve(reply('old-model'));
  assert.equal((await olderRead).models[0].id, 'old-model');
  assert.equal((await readOrcaModelCatalog(undefined, 'claude', options)).models[0].id, 'new-model');
});

test('a custom clock neither reads nor writes the shared Orca cache', async t => {
  const directory = await tempDir(t);
  const counterFile = path.join(directory, 'attempts.txt');
  const orcaBin = path.join(directory, 'orca.cjs');
  await writeFile(orcaBin, `#!/usr/bin/env node
const fs = require('node:fs');
const file = ${JSON.stringify(counterFile)};
const count = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;
fs.writeFileSync(file, String(count));
console.log(JSON.stringify({ ok: true, result: { agent: 'claude', origin: 'probe', models: [{ id: 'probe-' + count }] } }));
`, { mode: 0o700 });
  const prior = process.env.ORCA_CLI_COMMAND;
  process.env.ORCA_CLI_COMMAND = orcaBin;
  clearAgentModelCache();
  t.after(() => {
    if (prior === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = prior;
    clearAgentModelCache();
  });
  assert.equal((await readOrcaModelCatalog()).models[0].id, 'probe-1');
  assert.equal((await readOrcaModelCatalog(undefined, 'claude', { now: () => 1 })).models[0].id, 'probe-2');
  assert.equal((await readOrcaModelCatalog()).models[0].id, 'probe-1');
  assert.equal(Number(await readFile(counterFile, 'utf8')), 2);
});

test('Orca model discovery returns unavailable on invalid inputs, selector errors, legacy CLI, timeout or malformed payloads', async t => {
  const unavailable = (agent = 'claude') => ({ agent, source: 'unavailable', models: [], fetchedAt: null });
  let invoked = 0;
  const failIfCalled = async () => { invoked++; throw Error('should not invoke'); };
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'unmanaged', { run: failIfCalled }), unavailable('unmanaged'));
  assert.deepEqual(await readOrcaModelCatalog('', 'claude', { run: failIfCalled }), unavailable());
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'claude', { worktreePath: 'relative/path', run: failIfCalled }), unavailable());
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'claude', { worktreePath: '', run: failIfCalled }), unavailable());
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'claude', { worktreeIdentity: '', run: failIfCalled }), unavailable());
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'claude', { worktreeIdentity: 'bad id', run: failIfCalled }), unavailable());
  assert.deepEqual(await readOrcaModelCatalog(repository, 'codex', { worktreeIdentity: 'wt2:local:other', run: failIfCalled }), unavailable('codex'));
  assert.deepEqual(await readOrcaModelCatalog(otherRepository, 'codex', { worktreeIdentity: 'wt2:local:repo-a', run: failIfCalled }), unavailable('codex'));
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'codex', { worktreeIdentity: 'wt2:local:a', worktreePath: '/repo-a', run: failIfCalled }), unavailable('codex'));
  assert.equal((await readInstalledOrcaAgents({ repository: otherRepository, worktreeIdentity: 'wt2:local:repo-a', run: failIfCalled })).status, 'unavailable');
  assert.equal((await readInstalledOrcaAgents({ worktreeIdentity: 'wt2:local:a', worktreePath: '/repo-a', run: failIfCalled })).status, 'unavailable');
  assert.equal(invoked, 0);

  // Unmatched repository must not fall back to another repository or host catalog, even when extra worktree selectors are passed.
  const missingRepoRun = async (program, args, cwd) => {
    if (program === 'git') return 'https://github.com/' + (cwd === '/repo-a' ? repository : otherRepository) + '.git';
    if (args[0] === 'repo' && args[1] === 'list') {
      return envelope({
        repos: [{ id: 'a', kind: 'git', path: '/repo-a', gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repository } }],
      });
    }
    assert.fail('must not query models when repository is unmatched: ' + program + ' ' + args.join(' '));
  };
  assert.deepEqual(await readOrcaModelCatalog(otherRepository, 'claude', { run: missingRepoRun }), unavailable());
  assert.deepEqual(await readOrcaModelCatalog(otherRepository, 'codex', { worktreePath: '/repo-a', run: missingRepoRun }), unavailable('codex'));
  assert.deepEqual(await readOrcaModelCatalog(repository, 'codex', { worktreePath: '/repo-b', run: missingRepoRun }), unavailable('codex'));

  // Combining repository and worktreePath succeeds only when both verify against the same repository.
  const matchedWorktreeRun = async (program, args, cwd) => {
    if (program === 'git') return 'https://github.com/' + repository + '.git';
    if (args[0] === 'repo' && args[1] === 'list') {
      return envelope({
        repos: [{ id: 'a', kind: 'git', path: '/repo-a', gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repository } }],
      });
    }
    assert.deepEqual(args, ['agent', 'models', '--agent', 'codex', '--worktree', 'path:/repo-a-wt', '--json', '--environment', 'local']);
    return envelope({ agent: 'codex', origin: 'probe', models: [{ id: 'codex-a' }] });
  };
  assert.equal((await readOrcaModelCatalog(repository, 'codex', { worktreePath: '/repo-a-wt', run: matchedWorktreeRun })).models[0].id, 'codex-a');

  // selector_not_found (nonzero exit with JSON stdout & zero exit with ok:false, for both worktreePath and worktreeIdentity)
  const selectorError = JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } });
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'claude', {
    worktreePath: '/missing-worktree',
    run: async (_program, args) => {
      assert.deepEqual(args, ['agent', 'models', '--agent', 'claude', '--worktree', 'path:/missing-worktree', '--json', '--environment', 'local']);
      throw Object.assign(new Error('exit 1'), { stdout: selectorError, stderr: '' });
    },
  }), unavailable());
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'codex', {
    worktreeIdentity: 'wt2:local:missing',
    run: async (_program, args) => {
      assert.deepEqual(args, ['agent', 'models', '--agent', 'codex', '--worktree', 'identity:wt2:local:missing', '--json', '--environment', 'local']);
      return selectorError;
    },
  }), unavailable('codex'));

  // Legacy Orca CLI without `agent models` subcommand, CLI timeout, unreachable binary
  const legacyCases = [
    async () => { throw Object.assign(new Error('Unknown subcommand: models'), { stderr: 'Usage: orca agent <launch|installed>' }); },
    async () => { throw Object.assign(new Error('Command timed out'), { killed: true, code: 'ETIMEDOUT' }); },
    async () => { throw Object.assign(new Error('spawn orca-ide ENOENT'), { code: 'ENOENT' }); },
    async () => 'not-json-help-output',
    async () => JSON.stringify({ ok: true, result: null }),
    async () => envelope({ agent: 'claude', origin: 'saved-only', models: [{ id: 'stale-model' }] }),
    async () => envelope({ agent: 'codex', origin: 'probe', models: [{ id: 'wrong-agent-model' }] }),
    async () => envelope({ agent: 'claude', origin: 'probe', models: [] }),
    async () => envelope({ agent: 'claude', origin: 'probe', models: [{ id: '-bad' }, { id: 'has space' }, null] }),
    async () => envelope({ agent: 'claude', origin: 'probe', models: 'invalid' }),
  ];
  for (const run of legacyCases) {
    assert.deepEqual(await readOrcaModelCatalog(undefined, 'claude', { run }), unavailable());
  }

  // Private XIESHU_ORCA_RUNTIME_CLIENT is never used as a fallback and unavailable catalogs do not block manual configuration.
  const directory = await tempDir(t);
  const legacyClient = path.join(directory, 'runtime.cjs');
  await writeFile(legacyClient, 'exports.RuntimeClient = class { call() { return { result: { origin: "probe", models: [{ id: "private-fallback" }] } }; } };\n');
  assert.deepEqual(await readOrcaModelCatalog(undefined, 'claude', {
    env: { ...process.env, XIESHU_ORCA_RUNTIME_CLIENT: legacyClient, ORCA_CLI_COMMAND: path.join(directory, 'missing-orca') },
  }), unavailable());

  const filename = path.join(directory, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({ profile: { repository }, state: 'active' });
  const saved = await setAgentProfile({ repository, role: 'review', agent: 'claude', model: 'manual/custom-model', effort: 'high' }, { filename });
  assert.deepEqual([saved.effective.agent, saved.effective.model, saved.effective.effort], ['claude', 'manual/custom-model', 'high']);
});

test('review profiles ignore the frozen archive and reset to inheritance', async t => {
  const filename = path.join(await tempDir(t), 'registry.sqlite');
  const registry = openProjectStore(filename);
  t.after(() => registry.close());
  registry.put({profile: {repository}, state: 'active'});
  registry.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
    CREATE TRIGGER freeze_flow_plugins_UPDATE BEFORE UPDATE ON flow_plugins
      BEGIN SELECT RAISE(ABORT, 'frozen fixture'); END`);
  const archived = JSON.stringify({id: 'issue-review', scope: repoScope, enabled: false, model: 'legacy'});
  db.prepare('INSERT INTO flow_plugins VALUES(?,?,?)').run('issue-review', repoScope, archived);

  const getReview = async () => (await listAgentProfiles({filename, repository})).profiles.find(row => row.role === 'review');
  assert.equal((await getReview()).effective.model, null);
  await setAgentProfile({role: 'default', agent: 'claude', model: 'org-default'}, {filename});
  await setAgentProfile({role: 'review', repository, agent: 'codex', model: 'new-review', effort: 'high'}, {filename});
  assert.equal((await getReview()).override.effort, 'high');
  await setAgentProfile({role: 'review', repository, effort: 'medium'}, {filename, now: () => at});
  assert.deepEqual(registry.agentProfile(repoScope, 'review'),
    {role: 'review', scope: repoScope, agent: 'codex', model: 'new-review', effort: 'medium', updatedAt: at});
  assert.equal(db.prepare('SELECT data FROM flow_plugins').get().data, archived);
  await resetAgentProfile({role: 'review', repository}, {filename});
  const {effective, override} = await getReview();
  assert.deepEqual([override, effective.source, effective.model], [null, 'global-default', 'org-default']);
  await assert.rejects(setAgentProfile({role: 'review', repository: otherRepository, agent: 'codex'}, {filename}),
    {code: 'repository-not-registered'});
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
    'const args = process.argv.slice(2);\n' +
    'const [group, action] = args;\n' +
    'const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;\n' +
    'const repos = ' + JSON.stringify([{id: 'source', kind: 'git', path: source,
      gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}}]) + ';\n' +
    'let result;\n' +
    'if (group === "repo" && action === "list") result = {repos};\n' +
    'else if (group === "agent" && action === "installed") result = {agents: [{id:"codex",name:"Codex"}]};\n' +
    'else if (group === "agent" && action === "models") {\n' +
    '  if (flag("--worktree") !== "path:" + ' + JSON.stringify(source) + ' || !args.includes("--json") || flag("--environment") !== "local") process.exit(2);\n' +
    '  result = {agent: flag("--agent"), origin: "probe", models: ' + JSON.stringify([desktopModel]) + '};\n' +
    '} else process.exit(2);\n' +
    'console.log(JSON.stringify({ok: true, result}));\n', {mode: 0o700});
  const env = { ...process.env, XIESHU_PROJECT_STATE: filename, ORCA_CLI_COMMAND: orca,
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
  await assert.rejects(agents('configure', 'worker', ...scoped, '--agent', 'codex'), /未知 Agent 角色/);
  const draft = await agents('configure', 'lead', ...scoped, '--model', 'custom/model', '--effort', 'high');
  assert.deepEqual([draft.override.agent, draft.override.model, draft.override.effort], ['codex', 'custom/model', 'high']);
  const review = await agents('configure', 'review', ...scoped, '--model', 'reviewer', '--effort', 'medium');
  assert.deepEqual([review.effective.agent, review.effective.model, review.effective.effort], ['codex', 'reviewer', 'medium']);
  const reset = await agents('reset', 'lead', ...scoped);
  assert.deepEqual([reset.override, reset.effective.source], [null, 'global-default']);
  await assert.rejects(agents('reset', 'lead', '--agent', 'claude'), /项目管理/);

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
  const agyModels = await request('agents/models' + repoQuery + '&agent=antigravity&role=observer', limited);
  assert.equal(agyModels.status, 200);
  assert.deepEqual((await agyModels.json()).models[0].efforts.map(item => item.value), ['medium', 'high']);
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
  assert.equal((await post({role: 'lead', scope: 'global', agent: 'codex', operationKey: 'global'})).status, 403);
  const first = await post(review);
  assert.equal(first.status, 200);
  const receipt = await first.json();
  assert.equal(receipt.effective.effort, 'high');
  assert.deepEqual(await (await post({...review, repository: 'ACME/DEMO'})).json(), receipt);
  const conflict = await post({...review, effort: 'medium'});
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'idempotency-payload-mismatch');
  assert.deepEqual([receipt.effective.agent, receipt.effective.model, receipt.effective.effort], ['codex', 'reviewer', 'high']);

  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_agent_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.equal((await post({...review, effort: 'medium', operationKey: 'rollback'})).status, 500);
  assert.equal(store.agentProfile(repoScope, 'review').effort, 'high');
  db.exec('DROP TRIGGER reject_agent_receipt');

  const threadProfile = { scope: 'thread:' + thread.threadId, repository, role: 'observer', agent: 'claude', operationKey: 'thread' };
  assert.equal((await post({...threadProfile, repository: otherRepository}, operator)).status, 422);
  assert.equal((await post(threadProfile)).status, 200);
  assert.equal((await post({role: 'review', agent: 'claude', operationKey: 'global'}, operator)).status, 200);
  const reset = {scope: repoScope, repository, role: 'review', reset: true, operationKey: 'inherit'};
  const resetReceipt = await (await post(reset)).json();
  assert.deepEqual([resetReceipt.override, resetReceipt.effective.source], [null, 'global']);
  assert.deepEqual(await (await post(reset)).json(), resetReceipt);
  const patch = await post({...review, model: 'updated-review', effort: 'medium', operationKey: 'review-again'});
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
  assert.match(html, /<h1>Agent 管理<\/h1>/);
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

test('only equivalent stored role overrides can follow a default without changing the selection', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'profile-inheritance-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const filename = path.join(directory, 'registry.sqlite');
  const store = openProjectStore(filename);
  store.put({profile: {repository}, state: 'active'});
  store.close();
  const selection = {agent: 'codex', model: 'test-model', effort: 'high'};
  const review = async () => (await listAgentProfiles({filename, repository})).profiles.find(row => row.role === 'review');
  await setAgentProfile({repository, role: 'default', ...selection}, {filename});
  await setAgentProfile({repository, role: 'review', ...selection}, {filename});
  assert.equal((await review()).sameAsInherited, true);
  await setAgentProfile({role: 'review', ...selection, effort: 'medium'}, {filename});
  assert.equal((await review()).sameAsInherited, false, 'global role takes precedence over repository default');
  await resetAgentProfile({role: 'review'}, {filename});
  await resetAgentProfile({role: 'review', repository}, {filename});
  const {effective, sameAsInherited} = await review();
  assert.equal(sameAsInherited, false);
  assert.equal(effective.source, 'repository-default');
  for (const [key, value] of Object.entries(selection)) assert.equal(effective[key], value);
});
