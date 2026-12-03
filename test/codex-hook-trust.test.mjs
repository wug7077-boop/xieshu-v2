import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexHookTrust, codexHooksEnabled, codexTrustConfigPath, readCodexHookTrust } from '../src/control/codex-hook-trust.mjs';

test('Codex TOML diagnostics read the selected user config without changing it', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-trust-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'codex "profile"');
  const configPath = codexTrustConfigPath(root, { CODEX_HOME: dir });
  const filename = path.join(dir, 'hooks.json');
  const definition = { filename, event: 'Stop', groupIndex: 1, handlerIndex: 2,
    group: {}, handler: { type: 'command', command: ': xieshu-communication-stop; echo stop' } };
  const inspect = () => codexHookTrust(readCodexHookTrust(configPath), definition);
  assert.equal(codexTrustConfigPath(root, { CODEX_HOME: 'relative' }), path.join(root, '.codex/config.toml'));
  assert.equal(inspect(), 'untrusted');
  assert.equal(existsSync(configPath), false);

  mkdirSync(dir);
  const encoded = JSON.stringify(filename + ':stop:1:2');
  const configs = [
    [`# fake [hooks.state] in a comment
example = """
[hooks.state.${encoded}]
enabled = false
"""
[hooks.state]
${encoded} = { enabled = true } # deliberately unapproved
`, 'untrusted'],
    [`[hooks.state.${encoded}]
enabled = false
`, 'disabled'],
    ['[hooks.state\n', 'unknown'],
  ];
  for (const [toml, expected] of configs) {
    writeFileSync(configPath, toml);
    assert.equal(inspect(), expected);
    assert.equal(readFileSync(configPath, 'utf8'), toml);
  }
});

test('Codex 0.172 reads the hooks feature from the user and trusted invoking checkout', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-layers-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  const global = path.join(root, 'config.toml');
  const local = path.join(workspace, '.codex/config.toml');
  const enabled = () => codexHooksEnabled(readCodexHookTrust(global), workspace);
  const trusted = `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n`;
  assert.equal(enabled(), true);
  writeFileSync(global, '[features]\nhooks=false\n');
  writeFileSync(local, '[features]\nhooks=true\n');
  assert.equal(enabled(), false);
  writeFileSync(global, trusted + '[features]\nhooks=false\n');
  assert.equal(enabled(), true);
  assert.equal(codexHooksEnabled(readCodexHookTrust(global)), false);
  writeFileSync(global, trusted + '[features]\nhooks=true\n');
  writeFileSync(local, '[features]\nhooks=false\n');
  assert.equal(enabled(), false);
  writeFileSync(local, '[features]\nhooks="false"\n');
  assert.equal(enabled(), null);
  writeFileSync(local, '[features]\n');
  assert.equal(enabled(), true);
  writeFileSync(global, 'profile="test"\n' + trusted + '[profiles.test.features]\nhooks=true\n');
  assert.equal(enabled(), null);
  writeFileSync(global, '[features]\nhooks="true"\n');
  assert.equal(enabled(), null);
});

test('observed Codex 0.172.0 command fingerprints match exactly one handler and event', () => {
  // Public currentHash values from an isolated "hooks/list" for this literal harmless command.
  const fixtures = [
    ['SessionStart', 'session_start', 10, '414b58b61147d0589c74a4786f35c7acd30e3326ca37c8f09639a8ef196451c3'],
    ['UserPromptSubmit', 'user_prompt_submit', 10, '33df02aa9178251e9456045e2b18c66c2218a5b8e53ac29c1d11f109949de9dc'],
    ['Stop', 'stop', 10, '37bb491d2abdaf6d6859cee823da5658128000c390a5f43cc9672543c0811bff'],
    ['SessionEnd', 'session_end', 3, '44b09cdda67e3fc75085055c8cb42789975e32aacd3818afc5a49094a8f0a302'],
    ['Interrupt', 'interrupt', 3, 'd43c7518a02780cfe1260719a5adefdbe10fd68a00b7bb625f03ab92f6d21bf2'],
  ];
  const filename = '/fixture/.codex/hooks.json';
  for (const [event, key, timeout, digest] of fixtures) {
    const handler = { type: 'command', command: ": xieshu-communication-stop; printf '{}\\n'", timeout };
    const position = { filename, event, group: { hooks: [handler] }, handler, groupIndex: 0, handlerIndex: 0 };
    const readback = { state: { [`${filename}:${key}:0:0`]: { trusted_hash: 'sha256:' + digest } } };
    assert.equal(codexHookTrust(readback, position), 'trusted', event);
    assert.equal(codexHookTrust(readback, { ...position, groupIndex: 1 }), 'untrusted');
    assert.equal(codexHookTrust(readback, { ...position, handler: { ...handler, command: 'echo changed' } }), 'modified');
  }
  // 隔离 CODEX_HOME 的 hooks/list 实测：PreToolUse 的身份包含 matcher 原值。
  const handler = { type: 'command', command: ": xieshu-pretool-guard-hook; printf '{}\\n'", timeout: 10 };
  const matcher = 'Bash|apply_patch';
  const position = { filename, event: 'PreToolUse', group: { matcher, hooks: [handler] },
    handler, groupIndex: 0, handlerIndex: 0 };
  const readback = { state: { [`${filename}:pre_tool_use:0:0`]:
    { trusted_hash: 'sha256:9fb3722b6c8d169ce7d7cc7e3f8c8e636c513cb44d4bfef8ffc7928b60dac3ca' } } };
  assert.equal(codexHookTrust(readback, position), 'trusted');
  assert.equal(codexHookTrust(readback, {...position, group: {matcher: '*', hooks: [handler]}}), 'modified');
  assert.equal(codexHookTrust(readback, {...position, group: {hooks: [handler]}}), 'modified');

  // 隔离 CODEX_HOME 的 hooks/list 实测：SessionStart / SessionEnd 的身份同样包含 matcher 原值。
  for (const [event, key, timeout, matcher, digest] of [
    ['SessionStart', 'session_start', 10, 'Bash|Read|Write|Edit|NotebookEdit',
      '0dbc5dc9acfde0f39bf675cbbb862d3d06418f4e06a7c5d5642763a954a2c393'],
    ['SessionEnd', 'session_end', 3, 'Bash|apply_patch',
      'c4683724985a41a0f6061487d175fd0a7334c3eb1e2a9e40b09822a6079b1833'],
  ]) {
    const position = { filename, event, group: { matcher, hooks: [handler] },
      handler: {...handler, timeout}, groupIndex: 0, handlerIndex: 0 };
    const readback = { state: { [`${filename}:${key}:0:0`]: { trusted_hash: 'sha256:' + digest } } };
    assert.equal(codexHookTrust(readback, position), 'trusted', event);
    assert.equal(codexHookTrust(readback, {...position, group: {matcher: '*', hooks: [handler]}}), 'modified', event);
    assert.equal(codexHookTrust(readback, {...position, group: {hooks: [handler]}}), 'modified', event);
  }
});
