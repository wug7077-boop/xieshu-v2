import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexHookTrust, codexHooksEnabled, codexRepoHookSource, codexTrustConfigPath, readCodexHookTrust } from '../src/control/codex-hook-trust.mjs';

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

test('a trusted checkout can override the model before Codex loads Hook settings', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-model-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  const global = path.join(root, 'config.toml');
  const local = path.join(workspace, '.codex/config.toml');
  const user = `model=false\n[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n[features]\nhooks=true\n`;
  writeFileSync(global, user);
  const config = readCodexHookTrust(global);
  assert.equal(codexHooksEnabled(config), null);
  assert.equal(codexHooksEnabled(config, workspace), null);
  writeFileSync(local, 'model="test-model"\n');
  assert.equal(codexHooksEnabled(config, workspace), true);
  assert.equal(readFileSync(global, 'utf8'), user);
  writeFileSync(global, user.replace('model=false', 'model="test-model"'));
  writeFileSync(local, 'model=false\n');
  const validUser = readCodexHookTrust(global);
  assert.equal(codexHooksEnabled(validUser), true);
  assert.equal(codexHooksEnabled(validUser, workspace), null);
  writeFileSync(global, 'model="test-model"\n');
  assert.equal(codexHooksEnabled(readCodexHookTrust(global), workspace), true);
});

test('a bootstrap error outside the Hook settings cannot confirm a trusted runtime', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-bootstrap-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const configPath = path.join(root, 'config.toml');
  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  const grant = `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n[hooks.state.saved]\ntrusted_hash="sha256:example"\n`;
  const contents = 'approval_policy=false\n' + grant;
  writeFileSync(configPath, contents);
  const config = readCodexHookTrust(configPath, {home: root, env: {PATH: ''}});
  assert.equal(config.state.saved.trusted_hash, 'sha256:example');
  assert.equal(codexHooksEnabled(config), null);
  assert.equal(codexHooksEnabled(config, workspace), null);
  assert.equal(readFileSync(configPath, 'utf8'), contents);
});

// The synthetic installation and the profile being diagnosed have separate roots.
// Only the test account database binds this installation to the service account.
function accountCodexFixture(t, root, program) {
  const account = path.join(root, 'account');
  const pkg = path.join(account, '.local/lib/node_modules/@openai/codex');
  const entry = path.join(pkg, 'bin/codex.js');
  const bin = path.join(account, '.local/bin');
  mkdirSync(path.dirname(entry), {recursive: true});
  mkdirSync(bin, {recursive: true});
  writeFileSync(entry, '#!/usr/bin/env node\n' + program, {mode: 0o755});
  symlinkSync(entry, path.join(bin, 'codex'));
  symlinkSync(process.execPath, path.join(bin, 'node'));
  const info = os.userInfo();
  const accountInfo = t.mock.method(os, 'userInfo', () => ({...info, homedir: account}));
  syncBuiltinESMExports();
  t.after(() => {
    accountInfo.mock.restore();
    syncBuiltinESMExports();
  });
  return {bin, entry, pkg};
}

test('native diagnostics pin the running Node or packaged Codex image and isolate the inspected PATH', t => {
  if (process.platform !== 'linux') return t.skip('Linux diagnostic');
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-diagnostic-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {bin, entry, pkg} = accountCodexFixture(t, root, '// Mocked subprocess only');
  const inspected = path.join(root, 'profile');
  const first = path.join(inspected, '.local/bin');
  mkdirSync(first, {recursive: true});
  const firstNode = path.join(first, 'node');
  symlinkSync('/usr/bin/false', firstNode);
  const configPath = path.join(inspected, 'config.toml');
  writeFileSync(configPath, 'approval_policy="on-request"\n');

  let expectedImage = '/proc/self/exe';
  let expectedArgs = ['/proc/self/fd/3', '--no-global-search-paths', entry, 'features', 'list'];
  const launch = t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    assert.equal(file, '/usr/bin/bwrap');
    assert.deepEqual(args, ['--unshare-net', '--unshare-pid', '--die-with-parent', '--ro-bind', '/', '/',
      '--dev', '/dev', '--proc', '/proc', '--chdir', '/', '--', ...expectedArgs]);
    assert.deepEqual(options.env, {PATH: '/usr/bin:/bin', HOME: inspected, CODEX_HOME: inspected});
    const actual = fs.fstatSync(options.stdio[3], {bigint: true});
    const expected = fs.statSync(expectedImage, {bigint: true});
    assert.deepEqual([actual.dev, actual.ino], [expected.dev, expected.ino]);
    return 'hooks stable true\n';
  });
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });
  const inspect = () => codexHooksEnabled(readCodexHookTrust(configPath, {
    home: inspected, env: {PATH: first + path.delimiter + bin, NODE_OPTIONS: 'inert fixture'},
  }));
  // The npm entry's env shebang would select false. Pinning a different Node
  // for diagnostics would report settings for a client the session cannot start.
  assert.equal(inspect(), null);
  writeFileSync(configPath, '[features]\nhooks=true\n');
  assert.equal(inspect(), null);
  assert.equal(launch.mock.callCount(), 0);
  rmSync(firstNode);
  // env continues its PATH search when a shim's interpreter has disappeared.
  writeFileSync(firstNode, '#!' + path.join(root, 'missing') + '\n', {mode: 0o755});
  assert.equal(inspect(), true);
  assert.equal(launch.mock.callCount(), 0);
  writeFileSync(configPath, 'approval_policy="on-request"\n');
  assert.equal(inspect(), true);

  // A matching npm directory layout under the inspected HOME cannot vouch for itself.
  const otherEntry = path.join(inspected, '.local/lib/node_modules/@openai/codex/bin/codex.js');
  mkdirSync(path.dirname(otherEntry), {recursive: true});
  writeFileSync(otherEntry, '// inert fixture', {mode: 0o755});
  const selected = path.join(first, 'codex');
  symlinkSync(otherEntry, selected);
  assert.equal(inspect(), null);
  assert.equal(launch.mock.callCount(), 1);

  const target = {x64: 'x86_64', arm64: 'aarch64'}[process.arch];
  if (target) {
    // A packaged native client is identified by installation path before the ELF check.
    expectedImage = path.join(pkg, 'node_modules', '@openai', 'codex-linux-' + process.arch,
      'vendor', target + '-unknown-linux-musl', 'bin/codex');
    mkdirSync(path.dirname(expectedImage), {recursive: true});
    writeFileSync(expectedImage, '// inert fixture', {mode: 0o755});
    rmSync(selected);
    symlinkSync(expectedImage, selected);
    assert.equal(inspect(), null);
    writeFileSync(configPath, '[features]\nhooks=true\n');
    assert.equal(inspect(), null);
    assert.equal(launch.mock.callCount(), 1);
    writeFileSync(expectedImage, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    rmSync(firstNode);
    symlinkSync('/usr/bin/false', firstNode); // A packaged native client does not use Node.
    expectedArgs = ['/proc/self/fd/3', 'features', 'list'];
    assert.equal(inspect(), true);
    assert.equal(launch.mock.callCount(), 1);
    writeFileSync(configPath, 'approval_policy="on-request"\n');
    assert.equal(inspect(), true);
    assert.equal(launch.mock.callCount(), 2);
  }
});

test('additional settings use the installed client in the requested directory with read-only files', t => {
  try {
    execFileSync('/usr/bin/bwrap', ['--unshare-net', '--ro-bind', '/', '/', '--', '/bin/true'], {stdio: 'ignore'});
  } catch {
    return t.skip('read-only Linux namespaces unavailable');
  }
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-features-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  const configPath = path.join(root, 'config.toml');
  writeFileSync(configPath, 'approval_policy="on-request"\n');
  const {bin, entry} = accountCodexFixture(t, root, [
    'const fs = require("node:fs");',
    'if (process.argv.slice(2).join(" ") !== "features list") process.exit(1);',
    'const config = process.env.CODEX_HOME + "/config.toml";',
    'fs.accessSync(config, fs.constants.R_OK);',
    'try { fs.appendFileSync(config, "modified"); process.exit(1); } catch (error) { if (error.code !== "EROFS") throw error; }',
    'console.log("hooks stable " + (process.cwd() === "/"));',
  ].join('\n'));
  const options = {home: root, env: {PATH: bin}};
  const trust = `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n`;
  const complex = '[features]\nasync_compaction=[true,80]\n';
  for (const settings of ['approval_policy="on-request"\n', complex]) {
    writeFileSync(configPath, settings + trust);
    const config = readCodexHookTrust(configPath, options);
    assert.equal(codexHooksEnabled(config), true);
    assert.equal(codexHooksEnabled(config, workspace), false);
    assert.equal(readFileSync(configPath, 'utf8'), settings + trust);
  }
  // When only the trusted project has a complex feature, the independent
  // user scope still reads its own simple Hook switches.
  writeFileSync(configPath, trust + '[features]\nhooks=true\n');
  writeFileSync(path.join(workspace, '.codex/config.toml'), complex);
  const config = readCodexHookTrust(configPath, options);
  assert.equal(codexHooksEnabled(config), true);
  assert.equal(codexHooksEnabled(config, workspace), false);
  writeFileSync(entry, '#!/usr/bin/env node\nprocess.exit(1);');
  assert.equal(codexHooksEnabled(config, workspace), null);
});

test('system Codex settings participate even when the user and project only have simple Hook settings', t => {
  try {
    execFileSync('/usr/bin/bwrap', ['--unshare-net', '--ro-bind', '/', '/', '--', '/bin/true'], {stdio: 'ignore'});
  } catch {
    return t.skip('read-only Linux namespaces unavailable');
  }
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-system-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const system = path.join(root, 'system');
  const workspace = path.join(root, 'repo');
  mkdirSync(system);
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  writeFileSync(path.join(root, 'config.toml'), `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n`);
  // Redirect system-file discovery to the fixture. Its client still runs in the read-only sandbox.
  const list = fs.readdirSync;
  const directory = t.mock.method(fs, 'readdirSync', (dir, ...args) => list(dir === '/etc/codex' ? system : dir, ...args));
  syncBuiltinESMExports();
  t.after(() => {
    directory.mock.restore();
    syncBuiltinESMExports();
  });
  const {bin} = accountCodexFixture(t, root, [
    'const fs = require("node:fs");',
    'if (process.argv.slice(2).join(" ") !== "features list") process.exit(1);',
    'fs.accessSync(process.env.HOME + "/system/config.toml", fs.constants.R_OK);',
    'console.log("hooks stable " + (process.cwd() !== "/"));',
  ].join('\n'));
  const inspect = (searchPath = '') => {
    const config = readCodexHookTrust(path.join(root, 'config.toml'), {home: root, env: {PATH: searchPath}});
    return [codexHooksEnabled(config), codexHooksEnabled(config, workspace)];
  };
  assert.deepEqual(inspect(), [true, true]);
  // No Codex binary is on the diagnostic PATH yet. All three sources must
  // invalidate the local default, including when their contents cannot load.
  for (const file of ['config.toml', 'requirements.toml', 'managed_config.toml']) {
    const filename = path.join(system, file);
    writeFileSync(filename, '[features]\nhooks=false\n');
    assert.deepEqual(inspect(), [null, null], file);
    rmSync(filename);
  }
  writeFileSync(path.join(system, 'config.toml'), '[features]\nhooks=false\n');
  assert.deepEqual(inspect(bin), [false, true]);
});

test('Codex merges feature keys before resolving the codex_hooks alias', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-features-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  const global = path.join(root, 'config.toml');
  const local = path.join(workspace, '.codex/config.toml');
  const trust = `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n`;
  const cases = [
    ['codex_hooks=false', '', false],
    ['', 'codex_hooks=false', false],
    ['codex_hooks=false', 'codex_hooks=true', true],
    ['codex_hooks=true\nhooks=false', '', false],
    ['hooks=true\ncodex_hooks=false', '', true],
    ['hooks=false', 'codex_hooks=true', false],
    ['codex_hooks=false', 'hooks=true', true],
    ['hooks=false\ncodex_hooks="invalid"', '', null],
    ['codex_hooks=false', 'hooks="invalid"', null],
    ['codex_hooks="invalid"', 'codex_hooks=true', true],
  ];
  for (const [userFlags, localFlags, expected] of cases) {
    writeFileSync(global, trust + '[features]\n' + userFlags);
    writeFileSync(local, '[features]\n' + localFlags);
    assert.equal(codexHooksEnabled(readCodexHookTrust(global), workspace), expected, JSON.stringify([userFlags, localFlags]));
  }
  writeFileSync(global, '[features]\ncodex_hooks=true');
  writeFileSync(local, '[features]\ncodex_hooks=false');
  assert.equal(codexHooksEnabled(readCodexHookTrust(global), workspace), true);
});

test('feature settings beyond the two Hook switches require an available native diagnostic', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-feature-map-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  const global = path.join(root, 'config.toml');
  const local = path.join(workspace, '.codex/config.toml');
  const trust = `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n`;
  const read = () => readCodexHookTrust(global, {home: root, env: {PATH: ''}});
  for (const feature of [
    '[features.multi_agent_v2]\nmin_wait_timeout_ms=30000\nmax_wait_timeout_ms=100',
    '[features]\nasync_compaction=[true,80]',
    '[features]\nfoo=false',
    '[features]\ntool_registry={}',
  ]) {
    writeFileSync(global, trust + feature);
    assert.equal(codexHooksEnabled(read()), null);
    assert.equal(codexHooksEnabled(read(), workspace), null);
    writeFileSync(global, trust);
    writeFileSync(local, feature);
    assert.equal(codexHooksEnabled(read()), true);
    assert.equal(codexHooksEnabled(read(), workspace), null);
    writeFileSync(global, '[features]\nhooks=false');
    assert.equal(codexHooksEnabled(read(), workspace), false, 'ignore the untrusted project layer');
    rmSync(local);
  }
  writeFileSync(global, 'features="wrong"\n' + trust);
  writeFileSync(local, '[features]\nhooks=false');
  assert.equal(codexHooksEnabled(read()), null);
  assert.equal(codexHooksEnabled(read(), workspace), false);
});

test('a registered symlink uses the invoking checkout for features and the main checkout for hooks', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-symlink-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const alias = path.join(root, 'alias');
  const env = {CODEX_HOME: root};
  const global = path.join(root, 'config.toml');
  const git = (...args) => execFileSync('git', args, {stdio: 'pipe'});
  git('init', '--quiet', '--template=', main);
  git('-C', main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--allow-empty', '-m', 'fixture');
  git('-C', main, 'worktree', 'add', '--quiet', '--detach', linked);
  for (const [checkout, enabled] of [[main, true], [linked, false]]) {
    mkdirSync(path.join(checkout, '.codex'));
    writeFileSync(path.join(checkout, '.codex/config.toml'), `[features]\nhooks=${enabled}\n`);
  }
  symlinkSync(linked, alias, 'dir');
  const project = (p, level) => `[projects.${JSON.stringify(p)}]\ntrust_level="${level}"\n`;
  const enabled = () => codexHooksEnabled(readCodexHookTrust(global), alias);
  writeFileSync(global, project(main, 'untrusted') + project(linked, 'trusted') + project(alias, 'untrusted'));
  assert.equal(enabled(), false);
  assert.equal(codexRepoHookSource(alias, env)?.root, main);
  writeFileSync(global, project(main, 'trusted') + project(linked, 'untrusted'));
  assert.equal(enabled(), true);
  assert.equal(codexRepoHookSource(alias, env), null);
  rmSync(alias);
  symlinkSync(main, alias, 'dir');
  writeFileSync(path.join(main, '.codex/config.toml'), '[features]\nhooks=false');
  writeFileSync(global, project(main, 'trusted'));
  assert.equal(enabled(), false);
  assert.equal(codexRepoHookSource(alias, env)?.root, alias);
});

test('a malformed sibling hook state makes the entire approval file unreadable', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-sibling-state-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const configPath = path.join(root, 'config.toml');
  const filename = path.join(root, 'hooks.json');
  const position = {filename, event: 'Stop', groupIndex: 0, handlerIndex: 0, group: {}, handler: {type: 'command', command: 'true'}};
  const key = JSON.stringify(filename + ':stop:0:0');
  const hash = 'sha256:2ba34c7a02841fada06b868a093d041fd3d9de81883c789a321916b0aa118851';
  const approved = `[hooks.state]\n${key} = { trusted_hash = "${hash}" }\n`;
  for (const value of ['{enabled="false"}', '{trusted_hash=42}', '{trusted_content_hash=false}', 'false', '2025-01-07']) {
    writeFileSync(configPath, approved + 'sibling = ' + value);
    assert.equal(readCodexHookTrust(configPath), null, value);
    assert.equal(codexHookTrust(readCodexHookTrust(configPath), position), 'unknown');
  }
  writeFileSync(configPath, approved + 'sibling = {enabled=false, future_field=42}');
  assert.equal(codexHookTrust(readCodexHookTrust(configPath), position), 'trusted');
  writeFileSync(configPath, `[hooks.state]\n${key} = [false, "${hash}"]\n`);
  assert.equal(codexHookTrust(readCodexHookTrust(configPath), position), 'disabled');
  writeFileSync(configPath, `[hooks.state]\n${key} = [true, "${hash}"]\n`);
  assert.equal(codexHookTrust(readCodexHookTrust(configPath), position), 'trusted');

  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  writeFileSync(configPath, approved + `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n`);
  writeFileSync(path.join(workspace, '.codex/config.toml'), '[hooks.state.sibling]\nenabled="false"\n');
  assert.equal(codexHooksEnabled(readCodexHookTrust(configPath), workspace), null);
});

test('user and trusted checkout TOML must decode and load their project trust and inline hook declarations', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-codex-hook-toml-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const workspace = path.join(root, 'repo');
  mkdirSync(path.join(workspace, '.codex'), {recursive: true});
  const global = path.join(root, 'config.toml');
  const local = path.join(workspace, '.codex/config.toml');
  const approval = `[projects.${JSON.stringify(workspace)}]\ntrust_level="trusted"\n[hooks.state.saved]\nenabled=false\n`;
  const cases = [
    [Buffer.from([0x23, 0xff, 0x0a]), null],
    ['[projects.other]\ntrust_level="unsure"', null],
    ['[projects.other]\ntrust_level=false', null],
    ['[projects]\nother=false', null],
    ['[projects]\nother=["untrusted"]', true],
    ['[projects.other]\ntrust_level={trusted={}}', true],
    ['[projects.other]\ntrust_level={trusted=[1]}', null],
    ['[hooks]\nStop=7', null],
    ['[[hooks.Stop]]\nhooks=[{type="new_action"}]', null],
    ['[[hooks.Stop]]\nhooks=[{type="command", command="true"}]', true],
    ['[[hooks.Stop]]\nhooks=[{type="command", command="true", timeout=1}]', true],
    ['[[hooks.Stop]]\nhooks=[{type="command", command="true", timeout=1.0}]', null],
    ['[hooks]\nFuture="ignored"', true],
    ['\ufeff# valid UTF-8 BOM', true],
  ];
  for (const [layer, expected] of cases) {
    writeFileSync(local, '');
    writeFileSync(global, Buffer.concat([Buffer.from(layer), Buffer.from('\n' + approval)]));
    const config = readCodexHookTrust(global);
    assert.equal(codexHooksEnabled(config, workspace), expected, String(layer));
    if (String(layer).includes('[hooks')) {
      assert.equal(config.state.saved.enabled, false);
    }
    writeFileSync(global, approval);
    writeFileSync(local, layer);
    assert.equal(codexHooksEnabled(readCodexHookTrust(global), workspace), expected, String(layer));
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

test('a command fingerprint preserves exact u64 JSON operands', () => {
  const filename = '/fixture/.codex/hooks.json';
  const handler = {type: 'command', command: 'true', timeout: JSON.rawJSON('9007199254740993')};
  const position = {filename, event: 'UserPromptSubmit', groupIndex: 0, handlerIndex: 0, group: {}, handler};
  const config = {state: {[`${filename}:user_prompt_submit:0:0`]: {
    trusted_hash: 'sha256:23089744d14fd5fb47e459ea794f2383ecae71c9a4dbedafe9d08bffe47f2678',
  }}};
  assert.equal(codexHookTrust(config, position), 'trusted');
  handler.timeout = JSON.rawJSON('9007199254740992');
  assert.equal(codexHookTrust(config, position), 'modified');
  for (const token of ['1.0', '1e0', '18446744073709551616', '-1']) {
    handler.timeout = JSON.rawJSON(token);
    assert.equal(codexHookTrust(config, position), 'unknown', token);
  }
});

test('Codex normalizes negative zero u64 hook fields to zero before fingerprinting', () => {
  const filename = '/fixture/.codex/hooks.json';
  const handler = {type: 'command', command: 'true', timeout: 600,
    additionalContextLimit: JSON.rawJSON('-0')};
  const position = {filename, event: 'UserPromptSubmit', group: {}, handler, groupIndex: 0, handlerIndex: 0};
  const identity = {event_name: 'user_prompt_submit', hooks: [{additionalContextLimit: 0, async: false,
    command: 'true', timeout: 600, type: 'command'}]};
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const config = {state: {[`${filename}:user_prompt_submit:0:0`]: {trusted_hash: 'sha256:' + digest}}};
  assert.equal(codexHookTrust(config, position), 'trusted');

  handler.timeout = JSON.rawJSON('-0');
  handler.additionalContextLimit = 2500;
  const timeoutIdentity = {event_name: 'user_prompt_submit', hooks: [{async: false,
    command: 'true', timeout: 1, type: 'command'}]};
  const timeoutDigest = createHash('sha256').update(JSON.stringify(timeoutIdentity)).digest('hex');
  config.state[`${filename}:user_prompt_submit:0:0`].trusted_hash = 'sha256:' + timeoutDigest;
  assert.equal(codexHookTrust(config, position), 'trusted');
});
