import { codexPromptApproval, exec, fixture, item, promptEventKey } from './fixtures/project-injection.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { manageCommunicationHooks } from '../src/control/communication-hook.mjs';
import { codexHookTrust, readCodexHookTrust } from '../src/control/codex-hook-trust.mjs';

test('injection preserves a disabled Codex position during a matcher migration', async t => {
  const f = await fixture(t);
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const installed = JSON.parse(await readFile(file, 'utf8'));
  const groups = installed.hooks.PreToolUse;
  groups[0].matcher = 'OldMatcher';
  groups.push({matcher: 'Bash', hooks: [{type: 'command', command: 'echo user-hook'}]});
  const previous = JSON.stringify(installed);
  await writeFile(file, previous);
  const previousPlan = await f.injection('plan', {user: true});
  assert.equal(item(previousPlan, 'user-pretool-hook-codex').change, 'update');

  const disable = `[hooks.state."${file}:pre_tool_use:0:0"]\nenabled = false\n`;
  await writeFile(trustFile, disable);
  const nextPlan = await f.injection('plan', {user: true});
  const row = item(nextPlan, 'user-pretool-hook-codex');
  assert.equal(row.configurationStatus, 'drifted');
  assert.equal(row.runtimeStatus, 'disabled');
  assert.equal(row.change, 'skip');
  assert.equal(nextPlan.planId, previousPlan.planId);

  const applied = await f.injection('apply', {user: true, planId: previousPlan.planId});
  assert.equal(applied.expired, undefined);
  assert.ok(applied.results.every(result => result.id !== 'user-pretool-hook-codex'));
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), disable);

  const projectCli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const standalone = await exec(process.execPath, [projectCli, 'pretool-guard-hooks', 'install', '--user'], {
    cwd: f.directory, env: {...f.env, XIESHU_PROJECT_STATE: f.filename},
  });
  const direct = JSON.parse(standalone.stdout).agents.codex;
  assert.equal(direct.change, 'none');
  assert.match(direct.positionBlocker, /已停用/);
  assert.equal(await readFile(file, 'utf8'), previous);

  await rm(trustFile);
  groups[1].hooks[0].enabled = false;
  const thirdPartyDisabled = JSON.stringify(installed);
  await writeFile(file, thirdPartyDisabled);
  const thirdPartyPlan = await f.injection('plan', {user: true});
  assert.equal(item(thirdPartyPlan, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: thirdPartyPlan.planId});
  assert.equal(await readFile(file, 'utf8'), thirdPartyDisabled);

  delete groups[1].hooks[0].enabled;
  await writeFile(file, previous);
  const group = groups[1];
  const handler = group.hooks[0];
  const fingerprint = createHash('sha256').update(JSON.stringify({
    event_name: 'pre_tool_use', hooks: [{async: false, command: handler.command, timeout: 600, type: 'command'}], matcher: group.matcher,
  })).digest('hex');
  const approval = `[hooks.state."${file}:pre_tool_use:1:0"]\ntrusted_hash = "sha256:${fingerprint}"\n`;
  await writeFile(trustFile, approval);
  const approvedPosition = {filename: file, event: 'PreToolUse', group, handler, groupIndex: 1, handlerIndex: 0};
  assert.equal(codexHookTrust(readCodexHookTrust(trustFile), approvedPosition), 'trusted');
  const approvedPlan = await f.injection('plan', {user: true});
  assert.equal(approvedPlan.planId, previousPlan.planId);
  assert.equal(item(approvedPlan, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: approvedPlan.planId});
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), approval);

  const unreadable = '[incomplete';
  await writeFile(trustFile, unreadable);
  const unknownTrust = await f.injection('plan', {user: true});
  assert.equal(unknownTrust.planId, previousPlan.planId);
  assert.equal(item(unknownTrust, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: unknownTrust.planId});
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), unreadable);
});

test('a missing user-level Codex definition also reports unknown runtime state', async t => {
  const f = await fixture(t);
  const file = path.join(f.home, '.codex/hooks.json');
  await mkdir(path.dirname(file));
  await writeFile(file, JSON.stringify({hooks: {UserPromptSubmit: [{hooks: [{type: 'command', command: 'echo user-hook'}]}]}}));
  const result = item(await f.injection('status', {user: true}), 'user-clarification-hook-codex');
  assert.equal(result.status, 'missing');
  assert.equal(result.configurationStatus, 'missing');
  assert.equal(result.runtimeStatus, 'unknown');
});

test('standalone communication changes preserve approvals from the configured Codex home', async t => {
  const f = await fixture(t);
  const codexHome = path.join(f.directory, 'codex-home');
  await mkdir(codexHome);
  const projectCli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const hooks = action => exec(process.execPath, [projectCli, 'communication', action, f.target], {
    cwd: f.directory, env: {...f.env, CODEX_HOME: codexHome},
  });
  const manage = action => manageCommunicationHooks(action, undefined, {
    user: true, homeDir: f.home, env: {...f.env, CODEX_HOME: codexHome},
  });
  manage('install');
  const file = path.join(codexHome, 'hooks.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  const group = config.hooks.Stop[0];
  const owned = group.hooks[0];
  const handler = {type: 'command', command: 'echo external-hook', timeout: 600};
  group.hooks = [owned, {...owned}, handler];
  const previous = JSON.stringify(config);
  await writeFile(file, previous);
  const trustFile = path.join(codexHome, 'config.toml');
  const approval = await codexPromptApproval(file, 0, 'Stop', 2);
  await writeFile(trustFile, approval);
  assert.equal(codexHookTrust(readCodexHookTrust(trustFile), {
    filename: file, event: 'Stop', group, handler, groupIndex: 0, handlerIndex: 2,
  }), 'trusted');

  for (const action of ['install-hooks', 'uninstall-hooks']) await assert.rejects(hooks(action), /communication/);
  const installed = manage('install');
  const stop = installed.find(report => report.agents.codex?.event === 'Stop').agents.codex;
  assert.equal(stop.change, 'none');
  assert.match(stop.positionBlocker, /授权位置/);
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), approval);

  const uninstalled = manage('uninstall');
  const retained = uninstalled.find(report => report.agents.codex?.event === 'Stop').agents.codex;
  assert.equal(retained.change, 'none');
  assert.match(retained.positionBlocker, /授权位置/);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).hooks.Stop, config.hooks.Stop);
  assert.equal(await readFile(trustFile, 'utf8'), approval);
});

test('uninstall keeps the shared launcher when removal would move a third-party approval', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const original = await readFile(file, 'utf8');
  const originalLauncher = await readFile(launcher, 'utf8');
  const config = JSON.parse(original);
  const group = config.hooks.UserPromptSubmit[0];
  group.hooks.push({type: 'command', command: 'echo unrelated', timeout: 600});
  const withThirdParty = JSON.stringify(config);
  await writeFile(file, withThirdParty);
  const approval = await codexPromptApproval(file, 0, 'UserPromptSubmit', 1);
  await writeFile(trustFile, approval);

  const options = {user: true, uninstall: true};
  const plan = await f.injection('plan', options);
  assert.equal(item(plan, 'user-clarification-hook-codex').change, 'skip');
  assert.equal(item(plan, 'hook-launcher').change, 'skip');
  const held = await f.injection('apply', {...options, planId: plan.planId});
  assert.deepEqual(held.results, []);
  assert.equal(await readFile(file, 'utf8'), withThirdParty);
  assert.equal(await readFile(trustFile, 'utf8'), approval);
  assert.equal(await readFile(launcher, 'utf8'), originalLauncher);

  const disabled = `[hooks.state."${file}:${promptEventKey}:0:0"]\nenabled = false\n`;
  const ownedOnly = JSON.parse(original);
  ownedOnly.hooks.UserPromptSubmit = [ownedOnly.hooks.UserPromptSubmit[0]];
  await writeFile(file, JSON.stringify(ownedOnly));
  await writeFile(trustFile, disabled);
  assert.equal(item(await f.injection('plan', options), 'user-clarification-hook-codex').change, 'remove');
  await f.injection('apply', options);
  await assert.rejects(readFile(file, 'utf8'), {code: 'ENOENT'});
  assert.equal(await readFile(trustFile, 'utf8'), disabled);
});
