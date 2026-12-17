import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {managePretoolGuardHooks} from '../src/control/pretool-guard-hook.mjs';
import {manageStopGuardHooks, planStopGuardHooks} from '../src/control/stop-guard-hook.mjs';

test('安装、修复及卸载保留其他事件的数值原文及 Codex 已授权指纹', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'xieshu-hook-json-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const directory = path.join(home, '.codex');
  mkdirSync(directory);
  const filename = path.join(directory, 'hooks.json');
  const trustFile = path.join(directory, 'config.toml');
  const timeout = '9007199254740993';
  const hash = 'sha256:23089744d14fd5fb47e459ea794f2383ecae71c9a4dbedafe9d08bffe47f2678';
  const approval = `[hooks.state.${JSON.stringify(filename + ':user_prompt_submit:0:0')}]\ntrusted_hash = "${hash}"\n`;
  writeFileSync(trustFile, approval);
  writeFileSync(filename, `{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"true","timeout":${timeout},"extra":[-0,1.50e+2]}]}]}}`);

  const read = () => readFileSync(filename, 'utf8');
  const install = action => managePretoolGuardHooks(action, home, {user: true, homeDir: home, agents: ['codex']});
  const checkThirdParty = () => {
    const config = JSON.parse(read(), (_key, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value);
    const [third] = config.hooks.UserPromptSubmit[0].hooks;
    assert.equal(third.timeout.rawJSON, timeout);
    assert.deepEqual(third.extra.map(token => token.rawJSON), ['-0', '1.50e+2']);
    const identity = {event_name: 'user_prompt_submit', hooks: [
      {async: false, command: third.command, timeout: third.timeout, type: third.type},
    ]};
    assert.equal('sha256:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex'), hash);
    assert.equal(readFileSync(trustFile, 'utf8'), approval);
  };

  assert.equal((await install('install')).agents.codex.change, 'install');
  checkThirdParty();
  const installed = read();
  const drifted = installed.replace(' --agent codex --scope user', ' --agent codex --scope user --obsolete');
  assert.notEqual(drifted, installed);
  writeFileSync(filename, drifted);
  assert.equal((await install('install')).agents.codex.change, 'update');
  checkThirdParty();
  assert.equal((await install('uninstall')).agents.codex.change, 'remove');
  checkThirdParty();
});

test('用户级 Stop 计划与执行保留位置数组中重复事件的原文', t => {
  const repo = mkdtempSync(path.join(tmpdir(), 'xieshu-repo-hooks-'));
  t.after(() => rmSync(repo, {recursive: true, force: true}));
  const directory = path.join(repo, '.codex');
  mkdirSync(directory);
  const filename = path.join(directory, 'hooks.json');
  const options = {user: true, homeDir: repo, agents: ['codex'], env: {HOME: repo}};
  const third = {hooks: [{type: 'command', command: 'echo keep'}]};
  const managed = {hooks: [{type: 'command', command: ': xieshu-stop-guard-hook; true'}]};
  const duplicate = '[null,{"Stop":' + JSON.stringify([third]) + ',"Stop":' + JSON.stringify([managed]) + '}]';

  for (const action of ['uninstall', 'install']) {
    writeFileSync(filename, duplicate);
    const planned = planStopGuardHooks(action, repo, options).agents.codex;
    const applied = manageStopGuardHooks(action, repo, options).agents.codex;
    assert.equal(readFileSync(filename, 'utf8'), duplicate, action);
    for (const row of [planned, applied]) {
      assert.equal(row.status, 'conflict');
      assert.equal(row.change, 'none');
      assert.equal(row.configPath, filename);
    }
  }

  writeFileSync(filename, JSON.stringify([null, {Stop: [third, managed]}]));
  assert.equal(planStopGuardHooks('uninstall', repo, options).agents.codex.change, 'remove');
  assert.equal(manageStopGuardHooks('uninstall', repo, options).agents.codex.change, 'remove');
  assert.deepEqual(JSON.parse(readFileSync(filename, 'utf8')), {description: null, hooks: {Stop: [third]}});
});
