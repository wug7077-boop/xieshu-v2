import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { projectCommands } from '@xieshu-v2/project-console';

test('project CLI inherits runtime variables and configured overrides only', async t => {
  const repository = await mkdtemp(path.join(tmpdir(), 'project-env-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  await mkdir(path.join(repository, 'bin'));
  await writeFile(path.join(repository, 'bin/project.mjs'), `
    const { ORCA_CLI_COMMAND, GITHUB_TOKEN, UNRELATED_SERVICE_TOKEN, TEMPORAL_ADDRESS, XIESHU_PROJECT_STATE } = process.env;
    console.log(JSON.stringify({ ORCA_CLI_COMMAND, GITHUB_TOKEN, UNRELATED_SERVICE_TOKEN, TEMPORAL_ADDRESS, XIESHU_PROJECT_STATE }));
  `);
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env = { ...previous, ORCA_CLI_COMMAND: 'fixture-cli', GITHUB_TOKEN: 'fixture-github-token', UNRELATED_SERVICE_TOKEN: 'fixture',
    TEMPORAL_ADDRESS: 'inherited', XIESHU_PROJECT_STATE: 'inherited' };
  const statePath = path.join(repository, 'store');
  const { run, dispose } = projectCommands({ repository, statePath, temporalAddress: 'configured' });
  t.after(dispose);
  assert.deepEqual(await run(['doctor', 'test/repo']), {
    ORCA_CLI_COMMAND: 'fixture-cli', GITHUB_TOKEN: 'fixture-github-token', TEMPORAL_ADDRESS: 'configured', XIESHU_PROJECT_STATE: statePath,
  });
});
