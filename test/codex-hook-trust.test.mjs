import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexHookTrust, codexTrustConfigPath, readCodexHookTrust } from '../src/control/codex-hook-trust.mjs';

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
});
