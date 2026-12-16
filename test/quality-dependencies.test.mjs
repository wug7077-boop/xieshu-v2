import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readDependencies } from '../scripts/quality/dependencies.mjs';

function checkout(t, repository) {
  const root = mkdtempSync(path.join(tmpdir(), 'quality-dependencies-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8',
    env: {PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull}}).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:' + repository + '.git');
  function write(file, data) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(target, typeof data === 'string' ? data : JSON.stringify(data));
  }
  function commit() {
    git('add', '.');
    git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  return {root, write, commit};
}

test('dependency projection uses the pinned declarations, workspace boundaries and nearest npm lock entries', t => {
  const repo = 'wug7077-boop/xieshu-v2';
  const {root, write, commit} = checkout(t, repo);
  write('package.json', {name: 'root', workspaces: ['packages/*', '!packages/scratch', 'src/domain'],
    dependencies: {shared: '^1.0.0', local: 'workspace:*', custom: 'git+https://private/path'},
    devDependencies: {typescript: '5.9.3'}});
  write('packages/tool/package.json', {name: 'tool', dsh: {bundle: {patch: './cordis.patch.yml'}},
    peerDependencies: {'@deepseek-ai/cordis': '^4.1.0', shared: '>=2 <3'}});
  write('src/domain/package.json', {name: 'local', optionalDependencies: {addon: '~1.2.0'}});
  write('packages/scratch/package.json', {dependencies: {unrelated: '1.0.0'}});
  write('package-lock.json', {packages: {
    'node_modules/shared': {version: '1.2.0', resolved: 'https://private/path'},
    'node_modules/custom': {version: 'file:/private/path'},
    'node_modules/typescript': {version: '5.9.3'},
    'node_modules/@deepseek-ai/cordis': {version: '4.1.0'},
    'packages/tool/node_modules/shared': {version: '2.0.1'},
    'node_modules/unrelated': {version: '1.0.0'},
  }});
  const sha = commit();
  write('package.json', {dependencies: {newer: '3.0.0'}});
  commit();
  const rows = readDependencies(root, repo, sha);
  assert.equal(rows.length, 6);
  assert.doesNotMatch(JSON.stringify(rows), /unrelated|private|newer|workspace:|local/);
  assert.deepEqual(rows.filter(row => row.name === 'shared').map(row => row.version), ['1.2.0', '2.0.1']);
  assert.deepEqual(rows.find(row => row.name === '@deepseek-ai/cordis'), {
    name: '@deepseek-ai/cordis', version: '4.1.0', declared: '^4.1.0', kind: 'peerDependencies',
    source: 'packages/tool/package.json', componentIds: ['ui4328'],
  });
  assert.equal(rows.find(row => row.name === 'addon').version, null);
  assert.equal(rows.find(row => row.name === 'custom').declared, null);
  assert.equal(rows.find(row => row.name === 'custom').version, null);
  assert.throws(() => readDependencies(root, 'other/repo', sha));
  assert.throws(() => readDependencies(root, repo, 'HEAD'));
  assert.throws(() => readDependencies(root, repo, sha.slice(0, 8)));
});

test('standalone package locks stay separate, missing locks do not imply an installed version', t => {
  const repo = 'wug7077-boop/dsh-tunnel-view';
  const {root, write, commit} = checkout(t, repo);
  const pkg = {devDependencies: {'@deepseek-ai/cordis': '4.0.5'}, peerDependencies: {'@deepseek-ai/cordis': '^4.0.5'}};
  write('package.json', pkg);
  write('packages/renderer/package.json', pkg);
  write('packages/renderer/package-lock.json', {packages: {'node_modules/@deepseek-ai/cordis': {version: '4.0.5'}}});
  write('.scratch/other/package.json', pkg);
  write('src/scene-environment-plugin.ts', "import type { Context } from '@deepseek-ai/cordis'");
  const rows = readDependencies(root, repo, commit());
  assert.deepEqual(rows.map(row => row.version), [null, null, '4.0.5', '4.0.5']);
  assert.deepEqual(rows.map(row => row.declared), ['4.0.5', '^4.0.5', '4.0.5', '^4.0.5']);
  assert.deepEqual(rows.map(row => row.componentIds), [['environment'], ['environment'], [], []]);
});
