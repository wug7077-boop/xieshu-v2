import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parsePathAllowlist, parseProject, projectDigest, allowsChangedPaths, requireSinglePrProfile, singlePrContainerConfig } from '../src/domain/project.mjs';
import { readProject } from '../src/control/read-project.mjs';

const valid = () => ({
  repository: 'wug7077-boop/xieshu-v2',
  baseBranch: 'feat/orca-feedback',
  workflow: 'check.yml',
  job: 'delivery-checks',
  allowedPaths: ['src/domain/project.mjs', 'test/project.test.mjs'],
});

test('parseProject normalizes, sorts, and freezes the trusted profile', () => {
  const input = valid();
  input.allowedPaths.reverse();
  const project = parseProject(input);
  assert.deepEqual(project.allowedPaths, ['src/domain/project.mjs', 'test/project.test.mjs']);
  assert.equal(Object.isFrozen(project), true);
  assert.equal(Object.isFrozen(project.allowedPaths), true);
  assert.throws(() => project.allowedPaths.push('README.md'), TypeError);
  assert.equal(project.repository, 'wug7077-boop/xieshu-v2');
});

test('projectDigest hashes canonical content independent of allowlist order', () => {
  const first = valid();
  const second = { ...valid(), allowedPaths: [...valid().allowedPaths].reverse() };
  assert.match(projectDigest(first), /^[a-f0-9]{64}$/);
  assert.equal(projectDigest(first), projectDigest(second));
  assert.notEqual(projectDigest(first), projectDigest({ ...first, job: 'other-job' }));
});

test('allows only a non-empty set of exact allowlisted file paths', () => {
  const project = parseProject(valid());
  assert.equal(allowsChangedPaths(project, ['src/domain/project.mjs']), true);
  assert.equal(allowsChangedPaths(project, ['src/domain/project.mjs', 'test/project.test.mjs']), true);
  assert.equal(allowsChangedPaths(project, []), false);
  assert.equal(allowsChangedPaths(project, ['src/domain']), false);
  assert.equal(allowsChangedPaths(project, ['src/domain/project.mjs', 'README.md']), false);
  assert.equal(allowsChangedPaths(project, ['../project.mjs']), false);
  assert.equal(allowsChangedPaths(project, ['.git/config']), false);
});

test('parseProject rejects malformed identity, refs, workflow, job, and path lists', () => {
  const invalidCases = [
    { ...valid(), repository: 'owner/repo/extra' },
    { ...valid(), repository: '../repo' },
    { ...valid(), repository: 'owner/re po' },
    { ...valid(), baseBranch: 'feat//oops' },
    { ...valid(), baseBranch: 'feat/../oops' },
    { ...valid(), baseBranch: 'feat/orca feedback' },
    { ...valid(), workflow: '.github/workflows/check.yml' },
    { ...valid(), workflow: 'check.yml/extra' },
    { ...valid(), job: ' job' },
    { ...valid(), allowedPaths: [] },
    { ...valid(), allowedPaths: ['src/a', 'src/a'] },
    { ...valid(), allowedPaths: ['.github/workflows/check.yml'] },
    { ...valid(), allowedPaths: ['.git/config'] },
    { ...valid(), allowedPaths: ['src/../secret'] },
    { ...valid(), allowedPaths: ['/etc/passwd'] },
    { ...valid(), allowedPaths: ['src\\secret'] },
    { ...valid(), extra: true },
  ];
  for (const input of invalidCases) assert.throws(() => parseProject(input), TypeError);
});

test('parsePathAllowlist keeps exact paths and prefixes, drops blank lines and duplicates, and rejects invalid paths', () => {
  const allowlist = parsePathAllowlist('test/new.test.mjs\n\n  src/main.mjs  \n src/lib/ \ntest/new.test.mjs\n');
  assert.deepEqual(allowlist, ['src/lib/', 'src/main.mjs', 'test/new.test.mjs']);
  assert.equal(Object.isFrozen(allowlist), true);
  assert.deepEqual(parsePathAllowlist(['b.md', 'a.md', 'b.md']), ['a.md', 'b.md']);
  assert.deepEqual(parsePathAllowlist(''), []);
  assert.deepEqual(parsePathAllowlist('docs/README.md'), ['docs/README.md']);
  for (const text of ['../outside.mjs', '/etc/passwd', '.git/config', '.github/workflows/ci.yml', 'src/../secret',
    'src\\secret', 'C:\\secret', 'a:b.md', 'src//', 'docs/../README.md']) {
    assert.throws(() => parsePathAllowlist('README.md\n' + text), /路径白名单含无效路径/, text);
  }
  assert.throws(() => parsePathAllowlist(null), /路径白名单须为/);
  assert.throws(() => parsePathAllowlist([42]), /每一项须为路径文本/);
});

test('readProject reads only a validated config whose real path is outside the worktree', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xs-project-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'worktree');
  const external = path.join(root, 'operator-config');
  await mkdir(worktree);
  await mkdir(external);
  const config = path.join(external, 'project.json');
  await writeFile(config, JSON.stringify(valid()));

  const project = await readProject(config, { worktreePath: worktree });
  assert.deepEqual(project, parseProject(valid()));
  assert.equal(Object.isFrozen(project), true);

  const insideConfig = path.join(worktree, 'project.json');
  await writeFile(insideConfig, JSON.stringify(valid()));
  await assert.rejects(readProject(insideConfig, { worktreePath: worktree }), /outside the target worktree/);

  const link = path.join(worktree, 'linked-config.json');
  await symlink(config, link);
  // The resolved target remains outside, so the trusted external file is valid.
  assert.deepEqual(await readProject(link, { worktreePath: worktree }), parseProject(valid()));

  const linkToInside = path.join(external, 'inside-link.json');
  await symlink(insideConfig, linkToInside);
  await assert.rejects(readProject(linkToInside, { worktreePath: worktree }), /outside the target worktree/);

  await writeFile(config, '{broken');
  await assert.rejects(readProject(config, { worktreePath: worktree }), /valid JSON/);
});

test('parseProject accepts GitHub repository names with dots and underscores', () => {
  const project = parseProject({ ...valid(), repository: 'wug7077-boop/xieshu.v2_auto' });
  assert.equal(project.repository, 'wug7077-boop/xieshu.v2_auto');
});

test('accepts exact Actions job display names and GitHub repository punctuation', () => {
  const profile = parseProject({...valid(), repository:'example/.github', job:'Delivery checks (Node 24)'});
  assert.equal(profile.job, 'Delivery checks (Node 24)');
  assert.throws(() => parseProject({...valid(),repository:'example/..'}));
});

test('legacy delivery profile bytes and digest match the registered baseline', () => {
  for (const [name, digest] of [
    ['pilot', '43d2c902036bd66b3fd3357eb0ba6bfe3b8aebc1871c2624a7b5d9448d80faea'],
    ['product', '7ecd33cca4e02d2aefcf808342852ee4b98141a3c99aeccaa116fe3d14c65fa4'],
  ]) {
    const input = JSON.parse(readFileSync(new URL('../profiles/' + name + '.json', import.meta.url)));
    const expected = {repository: input.repository, baseBranch: input.baseBranch, workflow: input.workflow,
      job: input.job, allowedPaths: [...input.allowedPaths].sort()};
    assert.equal(JSON.stringify(parseProject(input)), JSON.stringify(expected));
    assert.equal(projectDigest(input), digest);
    assert.equal(projectDigest({...input, issueAdmission: 'required'}), digest);
  }
});

test('basic and read-only projects are canonical without a delivery profile', () => {
  const basic = {repository: 'acme/app', baseBranch: 'main'};
  assert.deepEqual(parseProject(basic), basic);
  const containers = {'read-only': {scope: ['docs'], mode: 'review'}};
  const project = parseProject({...basic, containers});
  assert.deepEqual(project, {...basic, containers});
  assert.notEqual(projectDigest(project), projectDigest(basic));
  assert.equal(projectDigest(project), projectDigest({...basic, containers: {'read-only': {mode: 'review', scope: ['docs']}}}));
  assert.ok(Object.isFrozen(project.containers['read-only'].scope));
  assert.equal(singlePrContainerConfig(project), null);
  assert.throws(() => requireSinglePrProfile(project), /single-pr/);
  assert.equal(allowsChangedPaths(project, ['docs']), false);
});

test('container form and policy aliases produce the legacy single-PR view', () => {
  const {repository, baseBranch, workflow, job, allowedPaths} = valid();
  const base = {repository, baseBranch};
  const config = {workflow, job, pathAllowlist: {enabled: false, paths: allowedPaths}, issuePolicy: 'required'};
  const expected = parseProject({...valid(), issueAdmission: 'required'});
  for (const input of [{...base, ...config}, {...base, containers: {'single-pr': config}}]) {
    assert.deepEqual(requireSinglePrProfile(input), expected);
    assert.equal(projectDigest(input), projectDigest(expected));
  }
  assert.deepEqual(parseProject({...valid(), issuePolicy: 'off', pathAllowlist: ['ignored']}), parseProject(valid()));
  assert.deepEqual(parseProject({...base, containers: {'single-pr': config, review: {}}}), {...expected, containers: {review: {}}});
});

test('rejects incomplete or invalid delivery configs in both layouts', () => {
  const {repository, baseBranch, workflow, job, allowedPaths} = valid();
  for (const config of [{workflow}, {workflow, job}, {issuePolicy: 'required'}, {workflow, job, allowedPaths, extra: 1},
    {workflow, job, pathAllowlist: {paths: []}}, {workflow, job, allowedPaths, pathAllowlist: 'bad'},
    {workflow, job, allowedPaths, issuePolicy: false}]) {
    for (const input of [{repository, baseBranch, ...config}, {repository, baseBranch, containers: {'single-pr': config}}]) {
      assert.throws(() => parseProject(input), TypeError);
    }
  }
  assert.throws(() => parseProject({repository, baseBranch, containers: {'single-pr': null}}), TypeError);
  assert.throws(() => parseProject({...valid(), containers: {'single-pr': {workflow, job, allowedPaths}}}), TypeError);
});
