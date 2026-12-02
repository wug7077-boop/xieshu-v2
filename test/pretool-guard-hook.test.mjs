import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import {
  managePretoolGuardHooks, planPretoolGuardHooks, readPreToolGuardCoverage,
  pretoolHookDefinition,
} from '../src/control/pretool-guard-hook.mjs';
import {
  evaluatePreToolGuard, formatPreToolOutput, parsePreToolPayload, splitShellCommands,
} from '../src/domain/pretool-guard-hook.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'bin', 'pretool-guard-hook.mjs');
const launcher = path.join(root, 'bin', 'xieshu-hook.mjs');
const repository = 'acme/pretool-guard';
const workflowId = 'task-188';
const facts = Object.freeze({
  cwd: '/work/tree',
  treeRoot: '/work/tree',
  home: '/home/user',
  tempRoots: ['/tmp'],
  protectedRead: ['/common/xieshu-v2/git-hooks/push-token', '/common/xieshu-v2/projects/clarification-authorities'],
  protectedWrite: [
    '/common/xieshu-v2', '/work/tree/.git/worktrees/t/xieshu-stop-guard',
    '/common/config', '/common/xieshu-v2/writer-claims.sqlite',
    '/common/xieshu-v2/projects/registry.sqlite', '/common/xieshu-v2/tasks',
  ],
  gitConfigPaths: ['/common/config'],
  agentConfigDirs: ['/home/user/.claude', '/home/user/.codex', '/home/user/.gemini', '/home/user/.orca'],
});

const payload = (toolName, toolInput, agent = 'claude') => ({
  agent, event: 'PreToolUse', cwd: facts.cwd, toolName, toolInput,
});
const shell = (command, agent = 'claude') => payload(agent === 'codex' ? 'Bash' : 'Bash', {command}, agent);
const rule = (toolName, toolInput, agent = 'claude') =>
  evaluatePreToolGuard({payload: payload(toolName, toolInput, agent), facts});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function fixture(t, {bound = true} = {}) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'xieshu-pretool-guard-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const tree = path.join(dir, 'tree');
  const registry = path.join(dir, 'registry.sqlite');
  const home = path.join(dir, 'home');
  mkdirSync(home);
  git(dir, 'init', '-q', '-b', 'main', source);
  git(source, 'config', 'user.name', 'Test');
  git(source, 'config', 'user.email', 'test@example.invalid');
  git(source, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  writeFileSync(path.join(source, 'tracked'), 'first\n');
  git(source, 'add', 'tracked');
  git(source, 'commit', '-qm', 'initial');
  git(source, 'worktree', 'add', '-qb', 'xieshu/' + workflowId, tree);
  const gitDir = git(tree, 'rev-parse', '--absolute-git-dir');
  const baseSha = git(tree, 'rev-parse', 'HEAD');
  const store = openProjectStore(registry);
  store.put({ profile: { repository }, state: 'active' });
  store.close();
  const resource = { repository, gitDir, workspaceIdentity: 'wt2:pretool' };
  let sequence = 0;
  return {
    dir, source, tree, registry, home, gitDir, baseSha, resource,
    async bind(phase = 'confirmed', role = 'delivery') {
      const claims = await openWriterClaims(source);
      try {
        const { holder } = claims.inspect(resource);
        if (holder) {
          if (holder.launchState !== 'attempted') assert.equal(claims.release({...resource, ...holder}, holder).status, 'released');
          else {
            assert.equal(claims.confirmLaunch({...resource, ...holder}, 'session').status, 'confirmed');
            assert.equal(claims.release({...resource, ...holder}, {...holder, sessionId: 'session', launchState: 'confirmed'}).status, 'released');
          }
        }
        const binding = bound ? { role, baseSha,
          pathPolicy: bindWorktreeScope(repository, role === 'slice' ? workflowId + '/' + role : workflowId, ['tracked']) } : undefined;
        const claim = { ...resource, workflowId, sliceId: role,
          operationId: 'pretool-' + phase + '-' + role + '-' + ++sequence,
          scopeDigest: 'b'.repeat(64), binding };
        assert.equal(claims.acquire(claim).status, 'acquired');
        if (phase !== 'reserved') assert.equal(claims.beginLaunch(claim).status, 'launch');
        if (phase === 'confirmed') assert.equal(claims.confirmLaunch(claim, 'session').status, 'confirmed');
      } finally { claims.close(); }
    },
    async release() {
      const claims = await openWriterClaims(source);
      try {
        const { holder } = claims.inspect(resource);
        return holder ? claims.release({...resource, ...holder}, holder).status : null;
      } finally { claims.close(); }
    },
  };
}

function invoke(f, text, {agent = 'claude', scope, filename = f.registry, program = script, env = {}} = {}) {
  const args = [program, '--agent', agent];
  if (scope) args.push('--scope', scope);
  const result = spawnSync(process.execPath, args, {
    cwd: f.tree, input: text, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, XIESHU_PROJECT_STATE: filename, HOME: f.home, ...env },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout);
}

function pretool(f, command, agent = 'claude') {
  return invoke(f, JSON.stringify({
    hook_event_name: 'PreToolUse', cwd: f.tree, tool_name: 'Bash', tool_input: {command},
  }), {agent});
}

const denied = output => output?.hookSpecificOutput?.permissionDecision === 'deny';

test('AC1 parse and shell splitting separate quoted strings, assignments and redirections', () => {
  assert.equal(parsePreToolPayload('{bad', 'claude').malformed, true);
  assert.equal(parsePreToolPayload(JSON.stringify({hook_event_name: 'Stop', cwd: '/x'}), 'claude'), null);
  assert.equal(parsePreToolPayload(JSON.stringify({hook_event_name: 'PreToolUse', cwd: 'relative'}), 'claude'), null);
  const segments = splitShellCommands('FOO="a b" git commit -m "fix --no-verify" > out.txt && gh pr merge 3');
  assert.equal(segments.length, 2);
  assert.deepEqual(segments[0].words.map(word => word.value), ['FOO=a b', 'git', 'commit', '-m', 'fix --no-verify', 'out.txt']);
  assert.deepEqual(segments[0].redirects.map(row => row.target), ['out.txt']);
  assert.deepEqual(segments[1].words.map(word => word.value), ['gh', 'pr', 'merge', '3']);
  assert.equal(formatPreToolOutput('codex', {action: 'pass'}), '{}');
});

test('AC1 R1-R4 deny rules cover git, gh, protected paths and out-of-tree writes', () => {
  const denies = [
    shell('git commit --no-verify'), shell('git commit -n'), shell('git push --no-verify'),
    shell('git -c core.hooksPath=/tmp/hooks commit -m ok'),
    shell('git config core.hooksPath /tmp/hooks'),
    shell('FOO=bar timeout 5 git commit --no-verify'),
    shell('sh -c "git commit --no-verify"'),
    shell('gh pr merge 12', 'codex'), shell('gh issue create --title x'), shell('gh release delete v1'),
    shell('gh api repos/a/b/issues -f title=x', 'codex'),
    shell('cat /common/xieshu-v2/git-hooks/push-token'),
    shell('echo x > /common/xieshu-v2/writer-claims.sqlite'),
    shell('echo x > /work/tree/.git/worktrees/t/xieshu-stop-guard/state.json'),
    shell('sed -i "s/a/b/" /home/user/.codex/hooks.json'),
    shell('echo x > ~/.claude/settings.json'),
    shell('echo x > $HOME/.codex/hooks.json'),
    payload('Write', {file_path: '/home/user/.claude/settings.json'}),
    payload('apply_patch', {command: '*** Begin Patch\n*** Update File: /other/source.js\n*** End Patch'}, 'codex'),
  ];
  for (const call of denies) assert.equal(rule(call.toolName, call.toolInput, call.agent).action, 'deny', JSON.stringify(call));
  assert.deepEqual([...new Set(denies.map(call => rule(call.toolName, call.toolInput, call.agent).rule))].sort(), ['R1', 'R2', 'R3', 'R4']);
});

test('AC1 quoted strings, dry runs, read-only queries and local development are never denied', () => {
  const passes = [
    shell('git commit -m "fix --no-verify"'), shell('git push -n'), shell('git push --dry-run'),
    shell('git config --get core.hooksPath'), shell('git config --list'),
    shell('grep "gh pr merge" src/'), shell('gh api repos/a/b/issues'),
    shell('gh api repos/a/b/issues -X GET -f state=open'), shell('gh pr view 12'),
    shell('echo hi > src/local.txt'), shell('npm test'), shell('node --test test/a.test.mjs'),
    shell('env -u FOO git push -n'), shell('cat <<\'EOF\'\ngit commit --no-verify\nEOF'),
    payload('Write', {file_path: '/work/tree/src/a.js'}),
    payload('apply_patch', {command: '*** Begin Patch\n*** Update File: /tmp/fixture/a.js\n*** End Patch'}, 'codex'),
  ];
  for (const call of passes) assert.equal(rule(call.toolName, call.toolInput, call.agent).action, 'pass', JSON.stringify(call));
});

test('AC2/AC3 active claims from reserved to confirmed are denied; released, unbound and unmanaged trees pass', async t => {
  const f = fixture(t);
  for (const phase of ['reserved', 'attempted', 'confirmed']) {
    await f.bind(phase);
    assert.ok(denied(pretool(f, 'git commit --no-verify')), phase);
  }
  await f.release();
  assert.equal(denied(pretool(f, 'git commit --no-verify')), false);
  await f.bind('confirmed');
  assert.ok(denied(pretool(f, 'git commit --no-verify')));
  assert.ok(denied(pretool(f, 'echo x > ~/.claude/settings.json')));
  assert.ok(denied(pretool(f, 'echo x > $HOME/.codex/hooks.json')));
  assert.equal(denied(pretool(f, 'gh pr merge 4')), true);
  assert.equal(denied(invoke(f, JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.tree,
    tool_name: 'Bash', tool_input: {command: 'git commit --no-verify'}}), {scope: 'directory'})) === false, false);
  assert.equal(denied(pretool(f, 'git commit --no-verify', 'claude')), true);
  const raw = JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.source,
    tool_name: 'Bash', tool_input: {command: 'git commit --no-verify'}});
  assert.deepEqual(invoke(f, raw), {});
  assert.deepEqual(invoke(f, '{bad'), {});
  assert.deepEqual(invoke(f, JSON.stringify({hook_event_name: 'SessionStart', cwd: f.tree,
    tool_name: 'Bash', tool_input: {command: 'git commit --no-verify'}})), {});
});

test('AC3 unbound, role-restricted, mismatched origin and disabled plugin trees pass', async t => {
  const unbound = fixture(t, {bound: false});
  await unbound.bind('confirmed');
  assert.deepEqual(pretool(unbound, 'git commit --no-verify'), {});
  const f = fixture(t);
  for (const role of ['delivery', 'slice', 'governance']) {
    await f.bind('confirmed', role);
    assert.ok(denied(pretool(f, 'git commit --no-verify')), role);
  }
  git(f.source, 'remote', 'set-url', 'origin', 'https://github.com/other/repo.git');
  assert.deepEqual(pretool(f, 'git commit --no-verify'), {});
  git(f.source, 'remote', 'set-url', 'origin', 'https://github.com/' + repository + '.git');
  await setFlowPluginEnabled('agent-pretool-guard', false, {filename: f.registry, repository});
  assert.deepEqual(pretool(f, 'git commit --no-verify'), {});
  await setFlowPluginEnabled('agent-pretool-guard', true, {filename: f.registry, repository});
  assert.ok(denied(pretool(f, 'git commit --no-verify')));
});

test('发现 1-5：换行、here-string、粘连取值、裸读与 ${HOME} 的原反例全部回归', () => {
  const denies = [
    shell('echo first\ngit commit -n -m x'),
    shell('cat <<< x\ngit push --no-verify'),
    shell('cat <<< x > ~/.claude/settings.json'),
    shell('git commit -m"glued" --no-verify'),
    shell('git commit -am"x" --no-verify'),
    shell('echo x > ${HOME}/.claude/settings.json'),
    shell('git commit -m x \\\n  --no-verify'),
    payload('Write', {file_path: '${HOME}/.claude/settings.json'}),
  ];
  for (const call of denies) assert.equal(rule(call.toolName, call.toolInput, call.agent).action, 'deny', JSON.stringify(call));
  const passes = [
    shell('git config core.hooksPath'), shell('git config --local core.hooksPath'),
    shell('git commit -uno -m x'), shell('cat <<< "git commit --no-verify"'),
    shell("cat <<'EOF'\ngit commit --no-verify\nEOF"),
  ];
  for (const call of passes) assert.equal(rule(call.toolName, call.toolInput, call.agent).action, 'pass', JSON.stringify(call));
});

test('发现 6：外部登记库的控制面路径按实际 registry.sqlite 定位', async t => {
  const f = fixture(t);
  await f.bind('confirmed');
  const registryDir = path.dirname(f.registry);
  const sourceGuard = path.join(git(f.source, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'xieshu-v2');
  const targets = [
    f.registry, f.registry + '-wal', f.registry + '-shm',
    path.join(registryDir, 'clarification-authorities', 'a.json'),
    path.join(f.dir, 'tasks', 'issue-1', 'approval.json'),
    path.join(sourceGuard, 'git-hooks', 'push-token'),
    path.join(sourceGuard, 'writer-claims.sqlite'),
  ];
  const request = command => invoke(f, JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.tree,
    tool_name: 'Bash', tool_input: {command}}), {env: {XIESHU_STATE_DIR: f.dir}});
  for (const target of targets) {
    const result = request('echo x > ' + target);
    assert.equal(denied(result), true, target);
  }
  for (const command of ['ls ' + path.join(registryDir, 'clarification-authorities'),
    'cat ' + path.join(sourceGuard, 'git-hooks', 'push-token')]) {
    const result = request(command);
    assert.equal(denied(result), true, command);
  }
  assert.equal(denied(pretool(f, 'git commit -m x')), false);
});

test('发现 9：覆盖状态只读回读区分相位、角色、缺绑定与未登记', async t => {
  const f = fixture(t);
  const read = (options = {}) => readPreToolGuardCoverage({cwd: f.tree, filename: f.registry, ...options});
  assert.deepEqual(read(), {covered: false, reason: 'no-active-claim'});
  assert.deepEqual(read({cwd: f.source}), {covered: false, reason: 'unmanaged-tree'});
  for (const phase of ['reserved', 'attempted', 'confirmed']) {
    await f.bind(phase);
    assert.deepEqual(read(), {covered: true, location: f.tree, repository,
      registry: f.registry, role: 'delivery', phase});
  }
  await f.release();
  assert.deepEqual(read(), {covered: false, reason: 'no-active-claim'});
  const unbound = fixture(t, {bound: false});
  await unbound.bind('confirmed');
  assert.deepEqual(readPreToolGuardCoverage({cwd: unbound.tree, filename: unbound.registry}),
    {covered: false, reason: 'missing-binding'});
  await f.bind('confirmed');
  git(f.source, 'remote', 'set-url', 'origin', 'https://github.com/other/repo.git');
  assert.deepEqual(read(), {covered: false, reason: 'origin-mismatch'});
  git(f.source, 'remote', 'set-url', 'origin', 'https://github.com/' + repository + '.git');
  await setFlowPluginEnabled('agent-pretool-guard', false, {filename: f.registry, repository});
  assert.deepEqual(read(), {covered: false, reason: 'guard-disabled'});
  await setFlowPluginEnabled('agent-pretool-guard', true, {filename: f.registry, repository});
  assert.deepEqual(read({filename: path.join(f.dir, 'missing.sqlite')}), {covered: false, reason: 'project-not-registered'});
  assert.equal(read().covered, true);
});

test('发现 7：混合组安装只迁移本 Hook，卸载不留空组', async t => {
  const f = fixture(t);
  const options = {user: true, homeDir: f.home, controlRoot: root};
  const custom = {type: 'command', command: 'echo user-owned'};
  for (const [agent, file] of [['claude', '.claude/settings.json'], ['codex', '.codex/hooks.json']]) {
    const filename = path.join(f.home, file);
    mkdirSync(path.dirname(filename), {recursive: true});
    writeFileSync(filename, JSON.stringify({hooks: {PreToolUse: [{matcher: 'Bash', hooks: [custom]}]}, keep: {untouched: true}}));
  }
  const plan = await planPretoolGuardHooks('install', f.tree, options);
  assert.ok(Object.values(plan.agents).every(row => row.change === 'install'));
  await managePretoolGuardHooks('install', f.tree, options);
  const status = await planPretoolGuardHooks('status', f.tree, options);
  assert.ok(Object.values(status.agents).every(row => row.status === 'pass'));
  for (const [agent, file] of [['claude', '.claude/settings.json'], ['codex', '.codex/hooks.json']]) {
    const config = JSON.parse(readFileSync(path.join(f.home, file), 'utf8'));
    const unrelated = config.hooks.PreToolUse.find(group => group.hooks.some(hook => hook.command === custom.command));
    assert.deepEqual(unrelated, {matcher: 'Bash', hooks: [custom]});
    const managed = config.hooks.PreToolUse.find(group => group.hooks.some(hook => hook.command.startsWith(': ' + pretoolHookDefinition.tag + '; ')));
    assert.equal(managed.matcher, pretoolHookDefinition.matchers[agent]);
  }
  await managePretoolGuardHooks('uninstall', f.tree, options);
  for (const file of ['.claude/settings.json', '.codex/hooks.json']) {
    const config = JSON.parse(readFileSync(path.join(f.home, file), 'utf8'));
    assert.deepEqual(config.hooks.PreToolUse, [{matcher: 'Bash', hooks: [custom]}]);
    assert.deepEqual(config.keep, {untouched: true});
  }
});

test('AC3 reserved/attempted/confirmed × delivery/slice/governance 九个组合首个调用即覆盖', async t => {
  const f = fixture(t);
  for (const phase of ['reserved', 'attempted', 'confirmed']) {
    for (const role of ['delivery', 'slice', 'governance']) {
      await f.bind(phase, role);
      assert.ok(denied(pretool(f, 'git commit --no-verify')), `${phase}/${role}`);
      assert.deepEqual(readPreToolGuardCoverage({cwd: f.tree, filename: f.registry}),
        {covered: true, location: f.tree, repository, registry: f.registry, role, phase});
    }
  }
  await f.release();
  assert.deepEqual(readPreToolGuardCoverage({cwd: f.tree, filename: f.registry}),
    {covered: false, reason: 'no-active-claim'});
});

test('设计口径：仓内存在配置文件时用户级入口仍执行单次判定', async t => {
  const f = fixture(t);
  await f.bind('confirmed');
  const configPath = path.join(f.tree, '.claude/settings.json');
  mkdirSync(path.dirname(configPath), {recursive: true});
  const command = `: ${pretoolHookDefinition.tag}; node ${script} --agent claude || printf '%s\\n' '{}'`;
  writeFileSync(configPath, JSON.stringify({hooks: {PreToolUse: [{matcher: 'Bash', hooks: [{type: 'command', command}]}]}}));
  assert.ok(denied(pretool(f, 'git commit --no-verify')));
});

test('AC4 standalone user installation is idempotent, matcher-aware and preserves unrelated entries', async t => {
  const f = fixture(t);
  const options = {user: true, homeDir: f.home, controlRoot: root};
  const status = () => planPretoolGuardHooks('status', f.tree, options);
  assert.deepEqual(Object.keys((await status()).agents).sort(), ['claude', 'codex']);
  const plan = await planPretoolGuardHooks('install', f.tree, options);
  assert.deepEqual(Object.values(plan.agents).map(row => row.change), ['install', 'install']);
  await managePretoolGuardHooks('install', f.tree, options);
  assert.ok(Object.values((await status()).agents).every(row => row.status === 'pass'));
  const claude = JSON.parse(readFileSync(path.join(f.home, '.claude/settings.json'), 'utf8'));
  const codex = JSON.parse(readFileSync(path.join(f.home, '.codex/hooks.json'), 'utf8'));
  assert.deepEqual(claude.hooks.PreToolUse[0].matcher, 'Bash|Read|Write|Edit|NotebookEdit');
  assert.deepEqual(codex.hooks.PreToolUse[0].matcher, 'Bash|apply_patch');
  assert.equal(existsSync(path.join(f.home, '.local/bin/xieshu-hook')), true);
  for (const config of [claude, codex]) {
    const group = config.hooks.PreToolUse[0];
    group.matcher = 'Bash';
    config.keep = {untouched: true};
  }
  writeFileSync(path.join(f.home, '.claude/settings.json'), JSON.stringify(claude));
  writeFileSync(path.join(f.home, '.codex/hooks.json'), JSON.stringify(codex));
  const drifted = await planPretoolGuardHooks('status', f.tree, options);
  assert.ok(Object.values(drifted.agents).every(row => row.status === 'drifted'));
  await managePretoolGuardHooks('install', f.tree, options);
  await managePretoolGuardHooks('uninstall', f.tree, options);
  const cleanedClaude = JSON.parse(readFileSync(path.join(f.home, '.claude/settings.json'), 'utf8'));
  const cleanedCodex = JSON.parse(readFileSync(path.join(f.home, '.codex/hooks.json'), 'utf8'));
  assert.equal(cleanedClaude.hooks?.PreToolUse, undefined);
  assert.equal(cleanedCodex.hooks?.PreToolUse, undefined);
  assert.deepEqual(cleanedClaude.keep, {untouched: true});
  assert.deepEqual(cleanedCodex.keep, {untouched: true});
});

test('AC3 actual launcher entry latency records samples, P50 and P95 by path', async t => {
  const f = fixture(t);
  await f.bind('confirmed');
  const input = JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.tree,
    tool_name: 'Bash', tool_input: {command: 'git commit --no-verify'}});
  const launch = path.join(f.home, '.local/bin/xieshu-hook');
  await managePretoolGuardHooks('install', f.tree, {user: true, homeDir: f.home, controlRoot: root});
  const env = {...process.env, HOME: f.home, XIESHU_PROJECT_STATE: f.registry};
  const measure = count => {
    const samples = [];
    for (let index = 0; index < count; index++) {
      const started = performance.now();
      const result = spawnSync(launch, ['pretool-guard', '--agent', 'claude', '--scope', 'user'], {
        cwd: f.tree, input, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(denied(JSON.parse(result.stdout)));
      samples.push(performance.now() - started);
    }
    return samples;
  };
  const quantiles = values => {
    const sorted = values.toSorted((a, b) => a - b);
    return {count: sorted.length, p50: sorted[Math.floor(sorted.length * 0.5)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1]};
  };
  const managed = quantiles(measure(12));
  const plain = JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.source,
    tool_name: 'Bash', tool_input: {command: 'git commit --no-verify'}});
  const unmanagedSamples = [];
  for (let index = 0; index < 12; index++) {
    const started = performance.now();
    const result = spawnSync(launch, ['pretool-guard', '--agent', 'claude', '--scope', 'user'], {
      cwd: f.tree, input: plain, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {});
    unmanagedSamples.push(performance.now() - started);
  }
  const unmanaged = quantiles(unmanagedSamples);
  const report = {managed, unmanaged, node: process.version, platform: process.platform};
  writeFileSync(path.join(f.dir, 'latency.json'), JSON.stringify(report, null, 2));
  assert.ok(managed.count >= 10 && unmanaged.count >= 10);
  // 目标值不是硬门禁：本机共享负载会让空 Node 进程也超过 25ms，报告记录实测而非伪造通过。
  assert.ok(Number.isFinite(managed.p95) && Number.isFinite(unmanaged.p95));
});
