import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../scripts/check-architecture.mjs', import.meta.url));

async function createProject(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-architecture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(['src', 'bin', 'packages'].map((name) => mkdir(path.join(root, name))));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  for (const [filename, contents] of Object.entries(files)) {
    const target = path.join(root, filename);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  return root;
}

function check(root) {
  const result = spawnSync(process.execPath, [checker], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.error, undefined, result.error?.message);
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test('rejects a domain decision that reaches the filesystem through a helper', async (t) => {
  const root = await createProject(t, {
    'src/domain/decision.mjs': "import { load } from '../shared/helper.mjs';\nexport const decide = load;\n",
    'src/shared/helper.mjs': "import { readFile } from 'node:fs/promises';\nexport const load = readFile;\n",
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /domain-explicit-input/);
  assert.match(result.output, /src\/domain\/decision\.mjs:1\b/);
  assert.match(result.output, /src\/domain\/decision\.mjs.*src\/shared\/helper\.mjs.*fs\/promises/s);
  assert.match(result.output, /领域/);
});

test('rejects a Temporal Workflow importing the GitHub adapter', async (t) => {
  const root = await createProject(t, {
    'src/engine/workflow.ts': "// workflow entry\nimport { publish } from '../github/activities.mjs';\nexport const workflow = publish;\n",
    'src/github/activities.mjs': 'export const publish = async () => undefined;\n',
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /workflow-activity-boundary/);
  assert.match(result.output, /src\/engine\/workflow\.ts:2\b/);
  assert.match(result.output, /src\/engine\/workflow\.ts.*src\/github\/activities\.mjs/s);
  assert.match(result.output, /Activity/);
});

test('rejects a workbench dynamically importing the delivery write entrypoint', async (t) => {
  const root = await createProject(t, {
    'packages/experiment-workbench/src/view.mjs': "const startDelivery = await import('../../../bin/delivery.mjs');\nexport { startDelivery };\n",
    'bin/delivery.mjs': 'export const startDelivery = async () => undefined;\n',
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /workbench-observes-delivery/);
  assert.match(result.output, /packages\/experiment-workbench\/src\/view\.mjs:1\b/);
  assert.match(result.output, /packages\/experiment-workbench\/src\/view\.mjs.*bin\/delivery\.mjs/s);
  assert.match(result.output, /experimentRecords/);
});

test('rejects coupling the read-only records bundle to the experiment runner', async (t) => {
  const root = await createProject(t, {
    'packages/experiment-records/src/index.mjs': "export { start } from '../../experiment-runner/src/index.mjs';\n",
    'packages/experiment-runner/src/index.mjs': 'export function start() {}\n',
  });

  const result = check(root);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /records-read-only/);
});

test('rejects flow-plugins importing control-plane or agent implementations directly', async (t) => {
  const root = await createProject(t, {
    'packages/flow-plugins/src/controller.mjs': "export { listFlowPlugins } from '../../../src/control/flow-plugins.mjs';\n",
    'src/control/flow-plugins.mjs': 'export const listFlowPlugins = async () => ({ plugins: [] });\n',
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /project-tools-use-controller-command/);
  assert.match(result.output, /packages\/flow-plugins\/src\/controller\.mjs:1\b/);
});

test('allows domain calculation and the workbench fixed-experiment entrypoint', async (t) => {
  const root = await createProject(t, {
    'src/domain/decision.mjs': 'export const decide = (candidate) => candidate.valid;\n',
    'bin/experiment.mjs': 'export const runExperiment = async () => undefined;\n',
    'packages/experiment-workbench/src/view.mjs': 'export const run = ctx => ctx.experimentRunner.start();\n',
    'packages/experiment-runner/src/launcher.mjs': "export { runExperiment } from '../../../bin/experiment.mjs';\n",
  });

  const result = check(root);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /架构检查通过/);
});
