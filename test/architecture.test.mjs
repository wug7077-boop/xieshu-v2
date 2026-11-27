import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../scripts/check-architecture.mjs', import.meta.url));

async function createProject(t, files, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-architecture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(['src', 'bin', 'packages'].map((name) => mkdir(path.join(root, name))));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    type: 'module',
    ...(options.workspaces ? { workspaces: ['packages/*'] } : {}),
  }));
  for (const [filename, contents] of Object.entries(files)) {
    const target = path.join(root, filename);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  for (const [pkgName, pkgDir] of Object.entries(options.workspaceLinks ?? {})) {
    const linkPath = path.join(root, 'node_modules', pkgName);
    await mkdir(path.dirname(linkPath), { recursive: true });
    await symlink(path.join(root, pkgDir), linkPath);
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

test('rejects the communication page importing the control-end implementation directly', async (t) => {
  const root = await createProject(t, {
    'packages/communication/src/http.mjs': "export { communicationService } from '../../../src/control/communication.mjs';\n",
    'src/control/communication.mjs': 'export const communicationService = () => undefined;\n',
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /project-tools-use-controller-command/);
  assert.match(result.output, /packages\/communication\/src\/http\.mjs:1\b/);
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

test('rejects cross-package private subpath imports via workspace package name', async (t) => {
  const root = await createProject(t, {
    'packages/precommit-workbench/package.json': JSON.stringify({
      name: '@xieshu-v2/precommit-workbench',
      type: 'module',
      exports: { '.': './src/index.mjs', './package.json': './package.json' },
    }),
    'packages/precommit-workbench/src/index.mjs': 'export const apply = () => undefined;\n',
    'packages/precommit-workbench/src/controller.mjs': 'export const internal = () => undefined;\n',
    'packages/gate-diagnostics/package.json': JSON.stringify({
      name: '@xieshu-v2/gate-diagnostics',
      type: 'module',
      exports: { '.': './src/index.mjs' },
    }),
    'packages/gate-diagnostics/src/index.mjs': [
      '// private subpath counterexample',
      "import { internal } from '@xieshu-v2/precommit-workbench/src/controller.mjs';",
      'export const probe = internal;',
    ].join('\n') + '\n',
  }, {
    workspaces: true,
    workspaceLinks: {
      '@xieshu-v2/precommit-workbench': 'packages/precommit-workbench',
      '@xieshu-v2/gate-diagnostics': 'packages/gate-diagnostics',
    },
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /no-unresolved-imports/);
  assert.match(result.output, /packages\/gate-diagnostics\/src\/index\.mjs:2\b/);
  assert.match(result.output, /@xieshu-v2\/precommit-workbench\/src\/controller\.mjs/);
  assert.match(result.output, /exports/);
});

test('rejects cross-package relative imports to unexported package files across packages, src, and bin', async (t) => {
  const root = await createProject(t, {
    'packages/precommit-workbench/package.json': JSON.stringify({
      name: '@xieshu-v2/precommit-workbench',
      type: 'module',
      exports: { '.': './src/index.mjs', './package.json': './package.json' },
    }),
    'packages/precommit-workbench/src/index.mjs': 'export const apply = () => undefined;\n',
    'packages/precommit-workbench/src/controller.mjs': 'export const internal = () => undefined;\n',
    'packages/gate-diagnostics/package.json': JSON.stringify({
      name: '@xieshu-v2/gate-diagnostics',
      type: 'module',
      exports: { '.': './src/index.mjs' },
    }),
    'packages/gate-diagnostics/src/index.mjs': [
      '// relative private counterexample',
      "import { internal } from '../../precommit-workbench/src/controller.mjs';",
      'export const probe = internal;',
    ].join('\n') + '\n',
    'src/control/consumer.mjs': [
      '// root src private counterexample',
      "import { internal } from '../../packages/precommit-workbench/src/controller.mjs';",
      'export const use = internal;',
    ].join('\n') + '\n',
    'bin/tool.mjs': [
      '// bin private counterexample',
      "import { internal } from '../packages/precommit-workbench/src/controller.mjs';",
      'export const run = internal;',
    ].join('\n') + '\n',
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /packages\/gate-diagnostics\/src\/index\.mjs:2 \[workspace-package-exports-only\]/);
  assert.match(result.output, /src\/control\/consumer\.mjs:2 \[workspace-package-exports-only\]/);
  assert.match(result.output, /bin\/tool\.mjs:2 \[workspace-package-exports-only\]/);
  assert.match(result.output, /packages\/precommit-workbench\/src\/controller\.mjs/);
});

test('rejects unresolvable imports with source line number and rule name', async (t) => {
  const root = await createProject(t, {
    'src/control/consumer.mjs': [
      '// missing imports',
      "import { missing } from './does-not-exist.mjs';",
      "import 'nonexistent-external-pkg/subpath';",
      'export const value = missing;',
    ].join('\n') + '\n',
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /src\/control\/consumer\.mjs:2 \[no-unresolved-imports\]/);
  assert.match(result.output, /src\/control\/consumer\.mjs:3 \[no-unresolved-imports\]/);
  assert.match(result.output, /nonexistent-external-pkg\/subpath/);
});

test('allows cross-package imports through package.json exports and intra-package private imports', async (t) => {
  const root = await createProject(t, {
    'packages/workbench-shell/package.json': JSON.stringify({
      name: '@xieshu-v2/workbench-shell',
      type: 'module',
      exports: {
        '.': './navigation.mjs',
        './package.json': './package.json',
      },
    }),
    'packages/workbench-shell/navigation.mjs': 'export const registerNavigation = () => undefined;\n',
    'packages/project-console/package.json': JSON.stringify({
      name: '@xieshu-v2/project-console',
      type: 'module',
      exports: {
        '.': { import: './commands.mjs', default: './commands.mjs' },
        './http': './http.mjs',
      },
    }),
    'packages/project-console/commands.mjs': 'export const runCommand = () => undefined;\n',
    'packages/project-console/http.mjs': 'export const sendJson = () => undefined;\n',
    'packages/project-console/internal.mjs': 'export const secret = 1;\n',
    'packages/gate-diagnostics/package.json': JSON.stringify({
      name: '@xieshu-v2/gate-diagnostics',
      type: 'module',
      exports: { '.': './src/index.mjs' },
    }),
    'packages/gate-diagnostics/src/controller.mjs': [
      "import { runCommand } from '@xieshu-v2/project-console';",
      'export const gateController = () => runCommand;',
    ].join('\n') + '\n',
    'packages/gate-diagnostics/src/index.mjs': [
      "import { registerNavigation } from '@xieshu-v2/workbench-shell';",
      "import { sendJson } from '@xieshu-v2/project-console/http';",
      "import { gateController } from './controller.mjs';",
      'export const apply = () => ({ registerNavigation, sendJson, gateController });',
    ].join('\n') + '\n',
    'bin/tool.mjs': [
      "import { runCommand } from '@xieshu-v2/project-console';",
      'export const main = runCommand;',
    ].join('\n') + '\n',
  }, {
    workspaces: true,
    workspaceLinks: {
      '@xieshu-v2/workbench-shell': 'packages/workbench-shell',
      '@xieshu-v2/project-console': 'packages/project-console',
      '@xieshu-v2/gate-diagnostics': 'packages/gate-diagnostics',
    },
  });

  const result = check(root);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /架构检查通过/);
});
