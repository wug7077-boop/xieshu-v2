import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProject, allowsChangedPaths } from '../src/domain/project.mjs';

const profiles = [
  {
    name: 'pilot',
    repository: 'wug7077-boop/xieshu-v2-pilot',
    baseBranch: 'main',
    workflow: 'pilot.yml',
    job: 'candidate-test',
    allowedFile: 'sum.mjs',
  },
  {
    name: 'product',
    repository: 'wug7077-boop/xieshu-v2',
    baseBranch: 'feat/orca-feedback',
    workflow: 'check.yml',
    job: 'delivery-checks',
    allowedFile: 'src/domain/project.mjs',
  },
];

for (const { name, repository, baseBranch, workflow, job, allowedFile } of profiles) {
  test(`bundled ${name} profile binds the expected repository, base and CI`, async () => {
    const file = new URL(`../profiles/${name}.json`, import.meta.url);
    const project = parseProject(JSON.parse(await readFile(file, 'utf8')));

    assert.equal(project.repository, repository);
    assert.equal(project.baseBranch, baseBranch);
    assert.equal(project.workflow, workflow);
    assert.equal(project.job, job);
    assert.equal(allowsChangedPaths(project, [allowedFile]), true);
    assert.equal(allowsChangedPaths(project, [allowedFile, `.github/workflows/${workflow}`]), false);
  });
}
