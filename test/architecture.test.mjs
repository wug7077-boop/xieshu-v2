import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectHookClosures } from '../scripts/hook-closure.mjs';
import { communicationClient, normalizeCommunicationApi } from '../src/control/communication-http.mjs';

const checker = fileURLToPath(new URL('../scripts/check-architecture.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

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
    'src/engine/delivery-core-v2.ts': "// workflow entry\nimport { publish } from '../github/activities.mjs';\nexport const workflow = publish;\n",
    'src/github/activities.mjs': 'export const publish = async () => undefined;\n',
  });

  const result = check(root);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /workflow-activity-boundary/);
  assert.match(result.output, /src\/engine\/delivery-core-v2\.ts:2\b/);
  assert.match(result.output, /src\/engine\/delivery-core-v2\.ts.*src\/github\/activities\.mjs/s);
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

test('isolates container config from control implementations and the CI page', async t => {
  const root = await createProject(t, {
    'packages/container-config/package.json': JSON.stringify({exports: './src/index.mjs'}),
    'packages/container-config/src/index.mjs': 'export {};\n',
    'packages/container-config/src/controller.mjs': "import '../../../src/control/config.mjs';\n",
    'packages/ci-panorama/src/index.mjs': "import '../../container-config/src/index.mjs';\n",
    'src/control/config.mjs': 'export {};\n',
    'bin/project.mjs': "import '../packages/container-config/src/index.mjs';\n",
  });

  const result = check(root);
  expectViolation(result, 'packages/container-config/src/controller.mjs', 1, 'project-tools-use-controller-command');
  expectViolation(result, 'packages/ci-panorama/src/index.mjs', 1, 'ci-panorama-read-only');
  expectViolation(result, 'bin/project.mjs', 1, 'backend-no-workbench');
});

test('rejects read-only pages importing delivery and CLI code or using server dependencies in the browser', async t => {
  const root = await createProject(t, {
    'packages/investigations/src/controller.mjs': "import '../../../src/control/investigation-release.mjs';\n",
    'packages/investigations/client/investigations.js': "import 'node:fs/promises';\n",
    'packages/worktrees/src/controller.mjs': "import '../../../bin/inventory.mjs';\n",
    'packages/worktrees/client/worktrees.js': "import '../src/controller.mjs';\n",
    'packages/ci-panorama/src/http.mjs': "import '../../investigations/src/controller.mjs';\nimport '../../worktrees/src/controller.mjs';\n",
    'src/control/investigation-release.mjs': 'export {};\n',
    'bin/inventory.mjs': 'export {};\n',
  });

  const { status, output } = check(root);
  assert.equal(status, 1, output);
  assert.match(output, /packages\/investigations\/src\/controller\.mjs:1 \[project-tools-use-controller-command\]/);
  assert.match(output, /packages\/worktrees\/src\/controller\.mjs:1 \[project-tools-use-controller-command\]/);
  assert.match(output, /packages\/investigations\/client\/investigations\.js:1 \[browser-client-boundary\]/);
  assert.match(output, /packages\/worktrees\/client\/worktrees\.js:1 \[browser-client-boundary\]/);
  assert.match(output, /packages\/ci-panorama\/src\/http\.mjs:1 \[ci-panorama-read-only\].*packages\/investigations\//);
  assert.match(output, /packages\/ci-panorama\/src\/http\.mjs:2 \[ci-panorama-read-only\].*packages\/worktrees\//);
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

function installedPackages(...names) {
  return Object.fromEntries(names.map(name => [`node_modules/${name}/index.js`, 'module.exports = {};\n']));
}

function expectViolation(result, file, line, rule) {
  assert.equal(result.status, 1, result.output);
  assert.ok(result.output.includes(`${file}:${line} [${rule}]`), result.output);
}

test('C0 and C1 reject IO and runtime adapters from contracts and Workflows', async t => {
  const root = await createProject(t, {
    ...installedPackages('@temporalio/workflow', '@deepseek-ai/cordis', '@cordisjs/core', 'cordis'),
    'src/platform/contracts/types.mjs': [
      "import './helper.mjs';",
      "import '@temporalio/workflow';",
      "import '../../control/adapter.mjs';",
      "import '../../engine/delivery-core-v2.ts';",
      "import '@cordisjs/core';",
    ].join('\n'),
    'src/platform/contracts/helper.mjs': "import 'node:fs/promises';",
    'src/control/adapter.mjs': 'export {};',
    'src/engine/delivery-core-v2.ts': [
      "import '../../packages/future-bundle/index.mjs';",
      "import '@deepseek-ai/cordis';",
      "import 'cordis';",
    ].join('\n'),
    'packages/future-bundle/index.mjs': 'export {};',
  });

  const result = check(root);
  for (const line of [1, 2, 3, 4, 5]) {
    expectViolation(result, 'src/platform/contracts/types.mjs', line, 'domain-explicit-input');
  }
  for (const line of [1, 2, 3]) {
    expectViolation(result, 'src/engine/delivery-core-v2.ts', line, 'workflow-activity-boundary');
  }
});

test('C0–C2 reject Node IO and Cordis hidden inside npm dependencies', async t => {
  const root = await createProject(t, {
    'src/platform/contracts/types.mjs': "\nimport 'io-helper';",
    'src/engine/delivery-core-v2.ts': "\nimport 'io-helper';",
    'src/control/adapter.mjs': "\nimport 'adapter-wrapper';",
    'node_modules/io-helper/index.js': "require('node:fs/promises');",
    'node_modules/adapter-wrapper/index.js': "require('cordis');",
    'node_modules/adapter-wrapper/node_modules/cordis/index.js': 'module.exports = {};',
  });

  const result = check(root);
  expectViolation(result, 'src/platform/contracts/types.mjs', 2, 'domain-explicit-input');
  expectViolation(result, 'src/engine/delivery-core-v2.ts', 2, 'workflow-activity-boundary');
  expectViolation(result, 'src/control/adapter.mjs', 2, 'backend-no-workbench');
  assert.match(result.output, /node_modules\/adapter-wrapper\/index\.js.*node_modules\/adapter-wrapper\/node_modules\/cordis/);
});

test('C2 rejects DSH, Cordis and UI bundles from backend and control commands', async t => {
  const commands = ['project', 'delivery', 'run-task', 'issue-task-controller', 'governance-worker-process', 'xieshu', 'future-hook'];
  const root = await createProject(t, {
    ...installedPackages('@deepseek-ai/cordis', '@cordisjs/core', 'cordis'),
    ...Object.fromEntries(commands.map(name => [`bin/${name}.mjs`, "\nimport '@deepseek-ai/cordis';"])),
    'src/control/probe.mjs': [
      "import '@deepseek-ai/cordis';",
      "import '@cordisjs/core';",
      "import 'cordis';",
      "import '../../packages/communication/src/http.mjs';",
      "import '../../packages/new-ui/client/page.js';",
      "import '../../packages/new-ui/src/register.mjs';",
    ].join('\n'),
    'packages/communication/src/http.mjs': 'export {};',
    'packages/new-ui/client/page.js': 'export {};',
    'packages/new-ui/src/register.mjs': 'export {};',
  });

  const result = check(root);
  for (const name of commands) expectViolation(result, `bin/${name}.mjs`, 2, 'backend-no-workbench');
  for (const line of [1, 2, 3, 4, 5, 6]) expectViolation(result, 'src/control/probe.mjs', line, 'backend-no-workbench');
});

test('C2 rejects imports into another business through a shared helper', async t => {
  const root = await createProject(t, {
    'src/business/a/index.mjs': "import '../b/private.mjs';\nimport '../../shared/helper.mjs';",
    'src/business/b/private.mjs': 'export {};',
    'src/shared/helper.mjs': "import '../business/c/private.mjs';",
    'src/business/c/private.mjs': 'export {};',
    'src/business/a.b/index.mjs': "import '../axb/private.mjs';",
    'src/business/axb/private.mjs': 'export {};',
  });

  const result = check(root);
  expectViolation(result, 'src/business/a/index.mjs', 1, 'business-isolation-a');
  expectViolation(result, 'src/business/a/index.mjs', 2, 'business-isolation-a');
  expectViolation(result, 'src/business/a.b/index.mjs', 1, 'business-isolation-a.b');
});

test('C3 catches same-package HTTP imports and server or IO dependencies behind a browser helper', async t => {
  const file = 'packages/communication/client/communication.js';
  const root = await createProject(t, {
    [file]: [
      '// browser entry',
      "import '../src/http.mjs';",
      "import '../../another-plugin/src/http.mjs';",
      "import '../../daemon-client/index.mjs';",
      "import '../../workbench-shell/control-page.mjs';",
      "import '../../../src/control/project.mjs';",
      "import '../../../bin/tool.mjs';",
      "import './helper.js';",
    ].join('\n'),
    'packages/communication/src/http.mjs': 'export {};',
    'packages/another-plugin/src/http.mjs': 'export {};',
    'packages/daemon-client/index.mjs': 'export {};',
    'packages/workbench-shell/control-page.mjs': 'export {};',
    'src/control/project.mjs': 'export {};',
    'bin/tool.mjs': 'export {};',
    'packages/communication/client/helper.js': "import 'node:fs/promises';",
  });

  const result = check(root);
  for (const line of [2, 3, 4, 5, 6, 7, 8]) expectViolation(result, file, line, 'browser-client-boundary');
});

test('C3 follows browser npm dependencies to Node IO', async t => {
  const file = 'packages/communication/client/communication.js';
  const root = await createProject(t, {
    [file]: "\nimport 'renderer';",
    'node_modules/renderer/index.js': "require('node:fs/promises');",
  });

  const result = check(root);
  expectViolation(result, file, 2, 'browser-client-boundary');
  assert.match(result.output, /node_modules\/renderer\/index\.js.*fs\/promises/);
});

test('C0–C3 allow contracts with explicit inputs, Workflow SDK, in-domain modules and browser helpers', async t => {
  const root = await createProject(t, {
    ...installedPackages('@temporalio/workflow', 'cordis', 'renderer'),
    'src/platform/contracts/input.mjs': 'export const valid = x => x != null;',
    'src/domain/decision.mjs': "export { valid } from '../platform/contracts/input.mjs';",
    'src/engine/delivery-core-v2.ts': "import '../domain/decision.mjs';\nimport '@temporalio/workflow';",
    'src/business/a/service.mjs': "import './private.mjs';\nimport '../../platform/contracts/input.mjs';",
    'src/business/a/private.mjs': 'export {};',
    'src/control/controller.mjs': "import '../business/a/service.mjs';",
    'bin/project.mjs': "import '../src/control/controller.mjs';",
    'bin/workbench.mjs': "import 'cordis';",
    'packages/communication/client/communication.js': "import './render.js';",
    'packages/communication/client/render.js': "import 'renderer';",
  });

  const result = check(root);
  assert.equal(result.status, 0, result.output);
});

const hookEntries = [
  'bin/stop-guard-hook.mjs',
  'bin/pretool-guard-hook.mjs',
  'src/agents/git-hook-check.mjs',
  'bin/clarification-hook.mjs',
  'bin/communication-hook.mjs',
];

test('C4 rejects a new local dependency at every audited Hook, even in a smaller closure', async t => {
  const files = { 'src/shared/new-helper.mjs': 'export {};' };
  for (const entry of hookEntries) {
    const specifier = path.posix.relative(path.posix.dirname(entry), 'src/shared/new-helper.mjs');
    files[entry] = `// smaller closure with an unreviewed module\nawait import('${specifier}');`;
  }

  const result = check(await createProject(t, files));
  for (const entry of hookEntries) expectViolation(result, entry, 2, 'hook-reviewed-closure');
});

test('C4 audits the import that expands a Hook closure and reports the entry reaching it', async t => {
  const entry = 'bin/stop-guard-hook.mjs';
  const helper = 'src/control/stop-guard-runtime.mjs';
  const packages = ['@temporalio/worker', '@octokit/rest', '@deepseek-ai/cordis', '@cordisjs/core', 'cordis', 'marked', 'yaml'];
  const root = await createProject(t, {
    ...installedPackages(...packages, 'new-transitive-dependency'),
    'node_modules/smol-toml/package.json': JSON.stringify({ exports: './dist/index.js' }),
    'node_modules/smol-toml/dist/index.js': "\nimport 'new-transitive-dependency';",
    [entry]: "\nimport '../src/control/stop-guard-runtime.mjs';",
    [helper]: [
      ...packages.map(name => `import '${name}';`),
      "import '../../packages/new-plugin/index.mjs';",
      "import 'node:dgram';",
      "import 'smol-toml';",
    ].join('\n'),
    'packages/new-plugin/index.mjs': 'export {};',
    'src/agents/git-hook-check.mjs': "\nimport 'smol-toml';",
  });

  const result = check(root);
  for (let line = 1; line <= packages.length + 2; line++) {
    expectViolation(result, helper, line, 'hook-reviewed-closure');
  }
  expectViolation(result, entry, 2, 'hook-lightweight-dependencies');
  expectViolation(result, 'node_modules/smol-toml/dist/index.js', 2, 'hook-reviewed-closure');
  expectViolation(result, 'src/agents/git-hook-check.mjs', 2, 'git-hook-no-npm');
  assert.match(result.output, /bin\/stop-guard-hook\.mjs.*src\/control\/stop-guard-runtime\.mjs.*@temporalio\/worker/);
});

test('C4 allows reviewed dependencies to remain or disappear independently for each Hook', async t => {
  const root = await createProject(t, {
    'node_modules/smol-toml/package.json': JSON.stringify({ exports: './dist/index.js' }),
    'node_modules/smol-toml/dist/index.js': 'export {};',
    'bin/stop-guard-hook.mjs': "import '../src/control/stop-guard-runtime.mjs';",
    'src/control/stop-guard-runtime.mjs': "import 'smol-toml';",
    'bin/pretool-guard-hook.mjs': "import 'node:util';",
    'src/agents/git-hook-check.mjs': "import 'node:child_process';",
    'bin/clarification-hook.mjs': "import 'node:util';",
    'bin/communication-hook.mjs': "import '../src/control/communication-hook-runtime.mjs';",
    'src/control/communication-hook-runtime.mjs': 'export {};',
  });

  const result = check(root);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /可清理的 Hook 闭包基线许可/);
});

test('AC3 C4: PreTool 复引 config-authority 与沟通 Hook 复引已删许可必须失败，本仓五入口实际可达与上限完全对齐', async t => {
  const root = await createProject(t, {
    'bin/pretool-guard-hook.mjs': "// re-import config-authority counterexample\nimport '../src/control/config-authority.mjs';\n",
    'src/control/config-authority.mjs': 'export const authority = 1;\n',
    'bin/communication-hook.mjs': "// re-import deleted builtin and local module\nimport 'node:module';\nimport '../src/control/project-store.mjs';\n",
    'src/control/project-store.mjs': 'export const openProjectStore = () => null;\n',
  });

  const result = check(root);
  expectViolation(result, 'bin/pretool-guard-hook.mjs', 2, 'hook-reviewed-closure');
  expectViolation(result, 'bin/communication-hook.mjs', 2, 'hook-reviewed-closure');
  expectViolation(result, 'bin/communication-hook.mjs', 3, 'hook-reviewed-closure');

  // 共享遍历校验本仓 5 个 Hook 入口：实际静态可达始终为经审上限子集、零越界、未使用列表与差集严格一致（允许合法收缩并提示清理）。
  const reports = await inspectHookClosures(repoRoot);
  const byEntry = Object.fromEntries(reports.map(item => [item.entry, item]));
  assert.deepEqual(Object.keys(byEntry).sort(), [...hookEntries].sort());
  for (const report of reports) {
    assert.equal(report.entryPresent, true, report.entry);
    assert.deepEqual(report.violations, [], report.entry);
    assert.ok(report.actualLocalCount <= report.allowedLocalCount, report.entry);
    assert.equal(report.actualLocal.length + report.unusedLocal.length, report.allowedLocal.length, report.entry);
    assert.equal(report.actualBuiltins.length + report.unusedBuiltins.length, report.allowedBuiltins.length, report.entry);
    assert.equal(report.actualPackages.length + report.unusedPackages.length, report.allowedPackages.length, report.entry);
    for (const item of report.actualLocal) assert.ok(report.allowedLocal.includes(item), `${report.entry}: ${item}`);
    for (const item of report.actualBuiltins) assert.ok(report.allowedBuiltins.includes(item), `${report.entry}: ${item}`);
    for (const item of report.actualPackages) assert.ok(report.allowedPackages.includes(item), `${report.entry}: ${item}`);
  }
  assert.deepEqual(byEntry['src/agents/git-hook-check.mjs'].allowedPackages, []);
  assert.deepEqual(byEntry['src/agents/git-hook-check.mjs'].actualPackages, []);
  assert.equal(byEntry['bin/communication-hook.mjs'].usesNetwork, true);
  for (const localOnly of ['bin/stop-guard-hook.mjs', 'bin/pretool-guard-hook.mjs', 'src/agents/git-hook-check.mjs', 'bin/clarification-hook.mjs']) {
    assert.equal(byEntry[localOnly].usesNetwork, false, localOnly);
    assert.equal(byEntry[localOnly].allowedUsesNetwork, false, localOnly);
  }
});

test('AC3 C4 行为测试：沟通 Hook 仅限本机回环地址，按协议拒绝远端主机与非 HTTP 方案', () => {
  for (const valid of ['http://127.0.0.1:4330', 'http://localhost:4330/', 'http://[::1]:4330']) {
    assert.equal(normalizeCommunicationApi(valid), valid.replace(/\/+$/, ''));
  }
  for (const remote of [
    'http://example.com:4330',
    'http://192.168.1.10:4330',
    'https://127.0.0.1:4330',
    'http://127.0.0.1.evil.test:4330',
    'ws://127.0.0.1:4330',
  ]) {
    assert.throws(() => normalizeCommunicationApi(remote), /本机回环地址/, remote);
    assert.throws(() => communicationClient(remote), /本机回环地址/, remote);
  }
});

test('AC3 C2: 限制后端、受限控制命令与共享库直接进入 DSH 包，仅放行观察者读取 live-delivery-source 且不误杀内部传递依赖', async t => {
  const baseFiles = {
    'packages/experiment-records/package.json': JSON.stringify({
      name: '@xieshu-v2/experiment-records',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      exports: {
        '.': './src/index.mjs',
        './live-delivery-source': './src/live-deliveries.mjs',
      },
    }),
    'packages/experiment-records/src/index.mjs': 'export const apply = () => undefined;\n',
    'packages/experiment-records/src/internal-helper.mjs': 'export const decode = value => value;\n',
    'packages/experiment-records/src/live-deliveries.mjs': "import { decode } from './internal-helper.mjs';\nexport const createLiveDeliverySource = () => ({ decode });\n",
    'packages/experiment-runner/package.json': JSON.stringify({
      name: '@xieshu-v2/experiment-runner',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      exports: { '.': './src/index.mjs', './mock-readonly': './src/mock-readonly.mjs' },
    }),
    'packages/experiment-runner/src/index.mjs': 'export const apply = () => undefined;\n',
    'packages/experiment-runner/src/mock-readonly.mjs': 'export const readOnlyProbe = () => true;\n',
    'packages/experiment-trace/package.json': JSON.stringify({
      name: '@xieshu-v2/experiment-trace',
      type: 'module',
      exports: { '.': './index.mjs' },
    }),
  };
  const workspaceLinks = {
    '@xieshu-v2/experiment-records': 'packages/experiment-records',
    '@xieshu-v2/experiment-runner': 'packages/experiment-runner',
    '@xieshu-v2/experiment-trace': 'packages/experiment-trace',
  };

  // 1) 正例：观察者经公开子入口 live-delivery-source 读取，其内部再引用包内模块不产生误报。
  const allowedRoot = await createProject(t, {
    ...baseFiles,
    'packages/experiment-trace/index.mjs': 'export const project = x => x;\n',
    'src/control/issue-observer.mjs': "import { createLiveDeliverySource } from '@xieshu-v2/experiment-records/live-delivery-source';\nexport const make = () => createLiveDeliverySource();\n",
  }, { workspaces: true, workspaceLinks });
  const allowedResult = check(allowedRoot);
  assert.equal(allowedResult.status, 0, allowedResult.output);

  // 2) 反例：直接越界（src 与 bin）、共享库绕行、错误调用者、观察者引用包根或其他 DSH 包。
  const badRoot = await createProject(t, {
    ...baseFiles,
    'packages/experiment-records/package.json': JSON.stringify({
      name: '@xieshu-v2/experiment-records',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      exports: {
        '.': './src/index.mjs',
        './live-delivery-source': './src/live-deliveries.mjs',
        './other': './src/live-deliveries.mjs',
      },
    }),
    'packages/experiment-trace/index.mjs': "// shared lib bypass\nimport { readOnlyProbe } from '@xieshu-v2/experiment-runner/mock-readonly';\nexport const bypass = readOnlyProbe;\n",
    'src/control/direct-bypass.mjs': "import { readOnlyProbe } from '@xieshu-v2/experiment-runner/mock-readonly';\nexport const use = readOnlyProbe;\n",
    'src/control/wrong-caller.mjs': "import { createLiveDeliverySource } from '@xieshu-v2/experiment-records/live-delivery-source';\nexport const use = createLiveDeliverySource;\n",
    'src/control/via-shared.mjs': "import { bypass } from '@xieshu-v2/experiment-trace';\nexport const use = bypass;\n",
    'bin/project.mjs': "import { readOnlyProbe } from '@xieshu-v2/experiment-runner/mock-readonly';\nexport const use = readOnlyProbe;\n",
    'src/control/issue-observer.mjs': [
      "import { apply } from '@xieshu-v2/experiment-records';",
      "import { readOnlyProbe } from '@xieshu-v2/experiment-runner/mock-readonly';",
      "import { createLiveDeliverySource as ok } from '@xieshu-v2/experiment-records/live-delivery-source';",
      "import { createLiveDeliverySource as byPhysical } from '../../packages/experiment-records/src/live-deliveries.mjs';",
      "export * from '@xieshu-v2/experiment-records/other';",
      'export const bad = [apply, readOnlyProbe, ok, byPhysical];',
    ].join('\n') + '\n',
  }, { workspaces: true, workspaceLinks });
  const badResult = check(badRoot);
  expectViolation(badResult, 'packages/experiment-trace/index.mjs', 2, 'backend-no-direct-dsh-packages');
  expectViolation(badResult, 'src/control/direct-bypass.mjs', 1, 'backend-no-direct-dsh-packages');
  expectViolation(badResult, 'src/control/wrong-caller.mjs', 1, 'backend-no-direct-dsh-packages');
  expectViolation(badResult, 'bin/project.mjs', 1, 'backend-no-direct-dsh-packages');
  expectViolation(badResult, 'src/control/issue-observer.mjs', 1, 'observer-dsh-export-only');
  expectViolation(badResult, 'src/control/issue-observer.mjs', 2, 'observer-dsh-export-only');
  expectViolation(badResult, 'src/control/issue-observer.mjs', 4, 'observer-dsh-export-only');
  expectViolation(badResult, 'src/control/issue-observer.mjs', 5, 'observer-dsh-export-only');
});

test('AC3 C2 运行期验证：禁用 DSH 与 Cordis 加载时，控制端观察者仍可导入、创建并关闭', () => {
  const probe = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    const blocked = [];
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (/^(?:@deepseek-ai\\/|@cordisjs\\/|cordis(?:\\/|$))/.test(specifier)) {
          blocked.push(specifier);
          throw new Error('DSH/Cordis disabled: ' + specifier);
        }
        return nextResolve(specifier, context);
      },
    });
    const { openProjectStore } = await import('./src/control/project-store.mjs');
    const { issueObserver } = await import('./src/control/issue-observer.mjs');
    const store = openProjectStore(':memory:');
    const observer = issueObserver(store, { temporalAddress: '127.0.0.1:7233' });
    await observer.close();
    store.close();
    assert.deepEqual(blocked, []);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('check-architecture.mjs fails when hook-closure-baseline.json references a missing hook entry', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-arch-missing-hook-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'scripts'), { recursive: true });
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await mkdir(path.join(dir, 'bin'), { recursive: true });
  await mkdir(path.join(dir, 'packages'), { recursive: true });
  await symlink(path.join(repoRoot, 'node_modules'), path.join(dir, 'node_modules'));
  const { copyFile } = await import('node:fs/promises');
  await copyFile(path.join(repoRoot, '.dependency-cruiser.cjs'), path.join(dir, '.dependency-cruiser.cjs'));
  await copyFile(path.join(repoRoot, 'package.json'), path.join(dir, 'package.json'));
  await copyFile(path.join(repoRoot, 'scripts/check-architecture.mjs'), path.join(dir, 'scripts/check-architecture.mjs'));
  await copyFile(path.join(repoRoot, 'scripts/hook-closure.mjs'), path.join(dir, 'scripts/hook-closure.mjs'));
  await writeFile(path.join(dir, 'src/dummy.mjs'), 'export const ok = true;\n');
  await writeFile(path.join(dir, 'scripts/hook-closure-baseline.json'), JSON.stringify({
    packages: [],
    hooks: { 'bin/non-existent-hook.mjs': { local: [], builtins: [], packages: [] } },
  }, null, 2));

  const res = spawnSync(process.execPath, [path.join(dir, 'scripts/check-architecture.mjs')], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.notEqual(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stderr, /hook-reviewed-closure/);
});
