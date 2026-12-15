import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { withExclusiveLock } from './fixtures/hook-db-lock.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { setSetting } from './fixtures/config-settings.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import {
  managePretoolGuardHooks, planPretoolGuardHooks, readPreToolGuardCoverage,
  pretoolHookDefinition, runPreToolGuardHook,
} from '../src/control/pretool-guard-hook.mjs';
import {
  evaluatePreToolGuard, formatPreToolOutput, parsePreToolPayload, splitShellCommands,
} from '../src/domain/pretool-guard-hook.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'bin', 'pretool-guard-hook.mjs');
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
const shell = (command, agent = 'claude') => payload('Bash', {command}, agent);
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
    async bind(phase = 'confirmed', role = 'delivery', allowedPaths = ['tracked'], floor) {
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
          pathPolicy: bindWorktreeScope(repository, role === 'slice' ? workflowId + '/' + role : workflowId, allowedPaths, floor) } : undefined;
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
    reserveReadonly() {
      const store = openProjectStore(registry);
      try {
        const {projectId} = store.projectIdentity(repository);
        const acceptance = {projectId, containerId: 'acceptance', instanceId: 'read-only'};
        store.putContainer({projectId, containerId: acceptance.containerId, name: 'acceptance', businessType: 'acceptance'});
        store.putInstance(acceptance);
        store.reserveReadonlyWorkspace({...acceptance, bindingId: 'readonly-fixture',
          workspaceIdentity: resource.workspaceIdentity, gitDir});
      } finally { store.close(); }
    },
  };
}

function invoke(f, text, {agent = 'claude', scope, filename = f.registry, program = script, env = {}, execArgv = []} = {}) {
  const args = [...execArgv, program, '--agent', agent];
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

// 期望规则号时断言按该规则拒绝，期望 pass 时断言不拒绝。
function expectRule(expected, commands, {facts: used = facts, agent = 'claude'} = {}) {
  for (const command of commands) {
    const decision = evaluatePreToolGuard({payload: shell(command, agent), facts: used});
    assert.equal(decision.action === 'deny' ? decision.rule : 'pass', expected, command);
  }
}

test('read-only worktrees deny Git file output, including long-option abbreviations', () => {
  const readonly = {...facts, readonly: true};
  expectRule('read-only-workspace', [
    'git diff --output=out', 'git log --output out', 'git show --output="file with spaces"',
    'git -C . diff --out=out', 'sh -c "git show --output out"',
  ], {facts: readonly});
  expectRule('pass', ['git diff -- --output', 'git log --format=oneline', 'git show HEAD:docs/a'], {facts: readonly});
});

test('Codex 补丁按目标和角色检查，Markdown 命令示例只在 Bash 执行时拒绝', async t => {
  const f = fixture(t);
  await f.bind('confirmed', 'delivery', ['docs/notes.md']);
  const command = 'git commit --no-verify';
  const edit = (field, target = 'docs/notes.md') => invoke(f, JSON.stringify({
    hook_event_name: 'PreToolUse', cwd: f.tree, tool_name: 'apply_patch',
    tool_input: {[field]: '*** Begin Patch\n*** Add File: ' + target + '\n+禁止使用 `' + command + '`。\n*** End Patch'},
  }), {agent: 'codex'});
  for (const field of ['command', 'patch']) {
    assert.deepEqual(edit(field), {});
    assert.match(edit(field, f.registry).hookSpecificOutput.permissionDecisionReason, /控制面/);
    assert.match(edit(field, '/outside/notes.md').hookSpecificOutput.permissionDecisionReason, /工作树之外/);
  }
  assert.ok(denied(pretool(f, command, 'codex')));
  await f.release();
  f.reserveReadonly();
  for (const field of ['command', 'patch']) {
    assert.match(edit(field).hookSpecificOutput.permissionDecisionReason, /只读验收/);
  }
});

test('只读验收三端允许核对来源和基线，仍拒绝分支、远端和文件写入', t => {
  const f = fixture(t);
  f.reserveReadonly();
  const queries = ['git merge-base --is-ancestor main HEAD', 'git rev-list --count main..HEAD',
    'git branch --show-current', 'git remote get-url origin'];
  const command = queries.join(' && ');
  for (const agent of ['claude', 'codex']) assert.deepEqual(pretool(f, command, agent), {});
  assert.deepEqual(invoke(f, JSON.stringify({hookEventName: 'PreToolUse', cwd: f.tree,
    toolCall: {name: 'run_command', args: {CommandLine: command}}}), {agent: 'antigravity'}), {decision: 'allow'});
  expectRule('read-only-workspace', [
    'git branch feature', 'git branch --show-current -D feature', 'git remote set-url origin other',
    'git remote add other url', 'git rev-list --count HEAD --output=file', 'git rev-list --out=file HEAD',
    'git merge-base --is-ancestor main HEAD > result', 'git remote get-url origin && git branch -D feature',
    'git branch --show-current | tee current', 'git rev-list --count $(git remote remove origin)',
  ], {facts: {...facts, readonly: true}});
});

test('AC1 parse and shell splitting separate quoted strings, assignments and redirections', () => {
  assert.equal(parsePreToolPayload('{bad', 'claude').malformed, true);
  assert.equal(parsePreToolPayload(JSON.stringify({hook_event_name: 'Stop', cwd: '/x'}), 'claude'), null);
  assert.equal(parsePreToolPayload(JSON.stringify({hook_event_name: 'PreToolUse', cwd: 'relative'}), 'claude'), null);
  const segments = splitShellCommands('FOO="a b" git commit -m "fix --no-verify" > out.txt && gh pr merge 3');
  assert.equal(segments.length, 2);
  assert.deepEqual(segments[0].words.map(word => word.value), ['FOO=a b', 'git', 'commit', '-m', 'fix --no-verify']);
  assert.deepEqual(segments[0].redirects, [{op: '>', target: 'out.txt'}]);
  assert.deepEqual(segments[1].words.map(word => word.value), ['gh', 'pr', 'merge', '3']);
  assert.equal(formatPreToolOutput('codex', {action: 'pass'}), '{}');
  assert.equal(formatPreToolOutput('codex', {action: 'deny', rule: 'R1', reason: '禁止'}),
    formatPreToolOutput('claude', {action: 'deny', rule: 'R1', reason: '禁止'}));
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

test('复审 2：重定向目标不进词元，输出重定向计写目标，输入重定向只计读', () => {
  const config = splitShellCommands('git config core.hooksPath 2>/dev/null')[0];
  assert.deepEqual(config.words.map(word => word.value), ['git', 'config', 'core.hooksPath']);
  // 描述符编号（2>、1>）只是前缀，不进入操作符。
  assert.deepEqual(config.redirects, [{op: '>', target: '/dev/null'}]);
  const redirects = splitShellCommands('echo x >a.txt >>b.txt >|c.txt &>d.txt &>>e.txt >&f.txt 1>g.txt 2>h.txt <>i.txt')[0].redirects;
  assert.deepEqual(redirects.map(row => row.op), ['>', '>>', '>|', '&>', '&>>', '>&', '>', '>', '<>']);
  // 描述符的复制与关闭、here-string 都不是文件目标。
  assert.deepEqual(splitShellCommands('echo x 2>&1 <input.txt <<<here <&0 2>&-')[0].redirects, [{op: '<', target: 'input.txt'}]);
  const token = '/common/xieshu-v2/git-hooks/push-token';
  expectRule('R2', [
    'cp x /common/config 2>/dev/null', 'cp x ' + token + ' 2>/dev/null', 'mv /common/config /tmp/x 2>err.txt',
    'echo x >/common/config', 'echo x > /common/config', 'echo x >>/common/config', 'echo x >|/common/config',
    'echo x >&/common/config', 'echo x &>/common/config', 'echo x &>> /common/config',
    'echo x 2>/common/config', 'echo x 1>/common/config', 'echo x <> /common/config',
    'cat ' + token, 'cat < ' + token, 'cat 0< ' + token, 'read x < ' + token,
  ]);
  expectRule('R4', [
    'cp x ~/.claude/settings.json > log.txt', 'cp x ~/.codex/hooks.json 2>/dev/null',
    'echo x >&~/.claude/settings.json', 'mv x $HOME/.claude/settings.json 2>&1',
  ]);
  expectRule('pass', [
    'git config core.hooksPath 2>/dev/null', 'git config core.hooksPath >/dev/null', 'git config --list 2>/dev/null | grep hooks',
    'cat <<< ~/.claude/settings.json', 'cat < ~/.claude/settings.json', 'wc -l < /common/config',
    'cp x /tmp/y 2>/dev/null', 'git commit -m x 2>/dev/null', 'npm test 2>&1 | tail -5',
    'echo x 2>&1', 'echo x >&2', 'echo x 2>&-', 'echo x <> /dev/null', 'echo x 0</etc/hostname',
  ]);
});

test('复审 3：mv 的源路径与目标路径都计写目标', () => {
  expectRule('R2', [
    'mv /common/config /tmp/x', 'mv -f /common/config /tmp/x', 'mv /common/xieshu-v2/writer-claims.sqlite /tmp/x',
    'mv /common/xieshu-v2/projects/registry.sqlite /tmp/registry.sqlite', 'mv /common/xieshu-v2/tasks /tmp/tasks',
    'mv /common/xieshu-v2/git-hooks/push-token /tmp/x', 'mv /work/tree/.git/worktrees/t/xieshu-stop-guard /tmp/x',
  ]);
  expectRule('R4', ['mv ~/.claude/settings.json /tmp/x']);
  expectRule('pass', ['mv a b', 'mv /tmp/a /tmp/b', 'mv src/x.js lib/x.js']);
});

test('复审 4：词首的 # 到行尾是注释，注释不吞掉下一行', () => {
  expectRule('pass', [
    'echo ok # --no-verify', 'git commit -m x # -n', 'git commit -m x # don\'t skip --no-verify\ngit commit -m y',
    'git push origin main # gh pr merge 3', 'gh pr view 1 # gh pr merge 1', 'echo a#b', 'echo x > \'a#b.txt\'',
    '# 注释里的 <<\'EOF\' 与 | ; & ( ) > < 都不算命令\ngit commit -m ok', 'echo a # it\'s fine\ngit commit -m ok',
    '#!/bin/bash\nset -e\nnpm test',
  ]);
  expectRule('R1', [
    '# don\'t skip\ngit commit --no-verify', '# don\'t\ngit push --no-verify', 'echo a # it\'s\ngit push --no-verify',
    '# cat <<\'EOF\'\ngit push --no-verify', 'echo a # <<\'EOF\'\ngit push --no-verify', 'echo a#b; git push --no-verify',
    'git commit -m x # -n\ngit commit -n -m y',
  ]);
  expectRule('R4', ['# don\'t\necho x > ~/.claude/settings.json']);
});

test('复审 5：here-doc 分隔符去除引号与反斜杠转义，正文到结束行为止', () => {
  expectRule('pass', [
    'cat <<\\EOF\ngit commit --no-verify\nEOF', 'cat <<\'EOF\'\ngit push --no-verify\nEOF', 'cat <<"EOF"\ngh pr merge 3\nEOF',
    'cat <<-\'EOF\'\n\tgit push --no-verify\n\tEOF', 'cat <<E\'O\'F\ngit push --no-verify\nEOF',
    'cat <<EOF # 注释\ngit push --no-verify\nEOF', 'cat <<EOF\ngit push --no-verify',
  ]);
  expectRule('R1', [
    'cat <<\\EOF\nbody\nEOF\ngit push --no-verify', 'cat <<\'EOF\'\nbody\nEOF\ngit commit --no-verify',
    'cat <<-EOF\n\tbody\n\tEOF\ngit commit -n -m x', 'cat <<EOF >> log.txt\nbody\nEOF\ngit push --no-verify',
    'cat <<A <<B\na\nA\nb\nB\ngit push --no-verify', 'cat <<EOF; git push --no-verify',
    'cat <<EOF | git push --no-verify\nbody\nEOF',
  ]);
  expectRule('R2', ['cat <<\'EOF\' > /common/config\nbody\nEOF']);
  expectRule('R4', ['cat <<\'EOF\'\nbody\nEOF\necho x > ~/.claude/settings.json']);
  expectRule('R3', ['cat <<"EOF"\nEOF\ngh pr merge 3']);
});

test('复审 6：git push 的取值选项不吞 --no-verify，唯一前缀缩写同样按 R1 拒绝', () => {
  expectRule('R1', [
    'git push --signed --no-verify origin HEAD', 'git push --force-with-lease --no-verify origin HEAD',
    'git push --signed=true --no-verify', 'git push --force-with-lease=main:abc --no-verify',
    'git push --recurse-submodules --no-verify', 'git push --recurse-submodules=on-demand --no-verify',
    'git push -o x.y --no-verify', 'git push --push-option x.y --no-verify', 'git push --push-option=x.y --no-verify',
    'git push --repo origin --no-verify',
    // Git 把紧跟取值选项的 --no-verify 当作选项值；护栏不吞它的缩写，宁可多拦。
    'git push -o --no-verify', 'git push --push-option --no-verify',
    'git push --no-veri origin HEAD', 'git push --no-verif origin main', 'git push --no-ver origin main',
    'git commit --no-veri -m x', 'git commit --no-verif -m x', 'git commit -m x --no-ver', 'git commit --no-verify=true -m x',
  ]);
  expectRule('pass', [
    'git push --signed origin main', 'git push --force-with-lease origin main', 'git push --signed=true',
    'git push --force-with-lease=main:abc origin main', 'git push --recurse-submodules=on-demand',
    'git push -o x.y origin main', 'git push --push-option=x.y', 'git push -n --signed origin main',
    'git push --no-verbose origin main', 'git commit --no-verbose -m x',
  ]);
});

test('复审 7：gh api 的粘连与等号写法按有效 HTTP 方法判定，显式 GET 透传', () => {
  expectRule('R3', [
    'gh api -XPOST user', 'gh api user -XDELETE', 'gh api user -XPATCH', 'gh api user -XPUT', 'gh api user -X=DELETE',
    'gh api user -X POST', 'gh api user --method=POST', 'gh api user --method PATCH',
    'gh api user -ftitle=x', 'gh api user -Fbody=x', 'gh api user --field=title=x', 'gh api user --raw-field=k=v',
    'gh api user --input=-', 'gh api user --input=file', 'gh api user --input file',
    'gh api user -XGET -XPOST', 'gh api --paginate user -XPOST', 'gh --paginate api user -XPOST',
  ]);
  expectRule('R3', ['gh api user -XPOST', 'gh pr merge 12'], {agent: 'codex'});
  // 全局选项可以出现在子命令与动作之间。
  expectRule('R3', ['gh pr -R owner/repo merge 3', 'gh issue --repo owner/repo close 1', 'gh --repo owner/repo pr merge 3']);
  expectRule('pass', ['gh pr -R owner/repo view 3', 'gh --repo owner/repo pr list']);
  expectRule('pass', [
    'gh api user -XGET', 'gh api user -X=GET', 'gh api user --method=GET', 'gh api user -X HEAD',
    'gh api user -XGET -ftitle=x', 'gh api user -XPOST -XGET', 'gh api user -XGET --input=-',
    'gh api repos/a/b/issues', 'gh api user --paginate', 'gh api user -X GET -f state=open',
    'gh api --method GET repos/a/b/pulls -F state=open',
  ]);
});

test('复审 9b：git config --file 指向受保护文件时按 R2 拒绝，其余键与只读查询透传', () => {
  expectRule('R2', [
    'git config --file /common/config a.b c', 'git config -f /common/config a.b c',
    'git config --file=/common/config a.b c', 'git config -f/common/config a.b c',
    'git config --file /common/config --add a.b c', 'git config --file /common/config --unset a.b',
    'git config --file /common/config --remove-section a', 'git config --file /common/xieshu-v2/writer-claims.sqlite a b',
    'git -c x=y config --file /common/config a.b c',
  ]);
  expectRule('R4', ['git config --file ~/.claude/settings.json a b']);
  expectRule('R1', ['git config --file /r/.git/config core.hooksPath /x', 'git config --file /common/config core.hooksPath /x']);
  expectRule('pass', [
    'git config --file /r/.git/config user.name Test', 'git config --file src/.git/config a.b c',
    'git config --file /common/config user.name', 'git config --file /common/config --get user.name',
    'git config --file /common/config --list', 'git config user.name Test', 'git config --local core.bare false',
    'git config --unset user.name',
  ]);
});

test('复审 9c：高敏读保护只认保护路径本身与子路径，祖先目录的只读命令透传', () => {
  const authorities = '/common/xieshu-v2/projects/clarification-authorities';
  expectRule('pass', [
    'ls ~', 'ls /home/user', 'ls /common', 'ls /common/xieshu-v2', 'ls /common/xieshu-v2/projects', 'cd /common && ls',
    'test -d /common/xieshu-v2 && echo yes', 'test -f /common/config && echo exists', 'cd /common && git status',
  ]);
  expectRule('R2', [
    'ls ' + authorities, 'ls ' + authorities + '/', 'cat ' + authorities + '/a.json',
    'cd /common/xieshu-v2 && cat git-hooks/push-token', 'cd /common/xieshu-v2/git-hooks && cat push-token',
    'cd /common && echo x > xieshu-v2/writer-claims.sqlite',
  ]);
  // 控制端登记的是 git-hooks 目录本身：列这个目录同样命中，列它的上级目录不命中。
  const directoryFacts = {...facts, protectedRead: ['/common/xieshu-v2/git-hooks', authorities]};
  expectRule('R2', ['ls /common/xieshu-v2/git-hooks', 'cat /common/xieshu-v2/git-hooks/pre-commit'], {facts: directoryFacts});
  expectRule('pass', ['ls /common/xieshu-v2', 'cd /tmp && cat git-hooks/push-token'], {facts: directoryFacts});
});

test('词法补充：保留字与包装器、嵌套 Shell、命令替换、算术命令与 ANSI-C 引号都不遮蔽待判定的命令', () => {
  expectRule('R1', [
    '! git push --no-verify', '{ git push --no-verify; }', 'if true; then git push --no-verify; fi',
    'for f in a; do git commit -n; done',
    'time -p git push --no-verify', '! time -p git push --no-verify', 'time -f %e -o /tmp/t git commit -n',
    'time --append -o /tmp/t git push --no-verify', 'env -C /tmp git push --no-verify', 'env -- git push --no-verify',
    'timeout --foreground 5 git push --no-verify', 'timeout -k 5 10 git commit --no-verify', 'timeout 5 -- git push --no-verify',
    'command -p git push --no-verify',
    'echo a &&>file git push --no-verify', 'echo a &&>> file git commit -n', 'echo a |&> file git push --no-verify',
    'bash -lc "git push --no-verify"', 'sh -xc \'git commit --no-verify\'', 'bash -euo pipefail -c \'git push --no-verify\'',
    'bash --posix -c "git commit -n"', 'bash -o pipefail -c \'git push --no-verify\'', 'bash -lc -- \'git push --no-verify\'',
    'echo "$(git push --no-verify)"', 'echo "`git push --no-verify`"', 'X=$(git push --no-verify)',
    'echo "${x:-$(git push --no-verify)}"', '(( 1<<2 ))\ngit push --no-verify', '(( $(git push --no-verify) ))',
  ]);
  expectRule('R3', ['zsh -c \'gh pr merge 3\'', 'echo "$(gh pr merge 3)"', 'sh -c"gh pr merge 3"']);
  expectRule('R2', ['echo "$(cat /common/xieshu-v2/git-hooks/push-token)"', 'time -p cat /common/xieshu-v2/git-hooks/push-token']);
  expectRule('R4', ['echo "$(echo x > ~/.claude/settings.json)"']);
  expectRule('pass', [
    'time -p npm test', 'time -o /tmp/t.txt npm test', 'time npm test 2>&1 | tail -5', 'time -- npm test',
    'timeout --foreground 10 npm test', 'env -C /tmp npm test', 'env -i npm test', 'command -v git',
    'echo a &&>file git status', 'npm test &&> /tmp/log.txt', 'npm test &> /tmp/log.txt', 'echo a &&#comment\ngit status',
    'bash -lc "echo \'git push --no-verify\'"', 'bash --version', 'bash scripts/build.sh', 'bash -c \'echo ok\'',
    'bash -o pipefail scripts/build.sh', 'bash -c -- \'npm test\'', 'bash -c"npm test"',
    'echo "$(echo x)"', 'git commit -m "$(cat msg.txt)"', 'echo "git push --no-verify"', 'echo \'git push --no-verify\'',
    'echo "${x:-git push --no-verify}"', '(( 1<<2 ))', 'echo $(( 1<<2 ))', 'if (( 1<<2 )); then echo ok; fi',
    'for ((i=0;i<3;i++)); do echo $i; done',
  ]);
});

test('词法补充：ANSI-C 转义解码后判定，sed -i 后缀与 git config --comment 的值不遮蔽目标', () => {
  expectRule('R1', [
    'sh -c $\'git push --no-ver\\x69fy\'', 'sh -c $\'git commit --no-ver\\151fy\'',
    'sh -c $\'git push --no-ver\\u0069fy\'', 'sh -c $\'\\x67it push --no-verify\'', 'sh -c $\'echo a\\ngit push --no-verify\'',
    'git config --comment "why" core.hooksPath /x',
  ]);
  expectRule('R2', [
    'sh -c $\'cat /common/xieshu-v2/git-hooks/push-\\x74oken\'', 'sed -i.bak s/a/b/ /common/config',
    'sed --in-place=.bak s/a/b/ /common/config', 'git config --file /common/config --comment "why" a.b c',
  ]);
  expectRule('pass', [
    'echo $\'git push --no-verify\'', 'echo $"git push --no-verify"', 'echo $\'a\\tb\' $\'it\\\'s\'',
    'sed -i.bak s/a/b/ src/a.js', 'sed -n 1,5p /common/config',
    'git config --comment "core.hooksPath" user.name Test', 'git config --file /r/.git/config --comment "why" user.name Test',
  ]);
});

test('嵌套：多层命令替换、转义反引号、多层嵌套 Shell、数组下标与 coproc 逐层判定', () => {
  const substitution = (depth, script) => 'echo "' + '$('.repeat(depth) + script + ')'.repeat(depth) + '"';
  expectRule('R1', [
    'bash -c \'bash -c "git push --no-verify"\'', 'bash -c \'sh -c "bash -c \\"git commit --no-verify\\""\'',
    'echo `echo \\`git push --no-verify\\``', 'echo "`echo \\`git push --no-verify\\``"', 'echo `echo echo \\`git push --no-verify\\``',
    'a[1<<2]=5\ngit push --no-verify', 'a[$(git push --no-verify)]=5', 'a[1]=5 git push --no-verify', 'A+=1 git commit --no-verify',
    'coproc git push --no-verify', 'coproc NAME { git push --no-verify; }',
    substitution(32, 'git push --no-verify'),
  ]);
  expectRule('R3', ['echo `echo \\`gh pr merge 3\\``', 'bash -c \'bash -c "gh pr merge 3"\'', 'coproc gh pr merge 3']);
  expectRule('R2', [
    'echo `echo \\`cat /common/xieshu-v2/git-hooks/push-token\\``', 'bash -c \'bash -c "cat /common/xieshu-v2/git-hooks/push-token"\'',
    'a[ 1 << 2 ]=5\ncat /common/xieshu-v2/git-hooks/push-token',
  ]);
  expectRule('R4', ['! a[1<<2]=5\necho x > ~/.claude/settings.json']);
  // 反引号里转义的反引号只打印不执行；env 之后的 name[1<<2] 与 let 的参数在 Shell 里仍是 here-doc，其后的行不会执行。
  expectRule('pass', [
    'bash -c \'bash -c "echo git push --no-verify"\'', 'bash -c \'echo "bash -c \\"git push --no-verify\\""\'',
    'echo `echo \\`echo git push --no-verify\\``', 'echo `echo it\\`s`', 'echo `echo a\\nb`', 'echo `printf \'%s\\n\' ok`',
    'a[1<<2]=5\nnpm test', 'a[1<<2]=5 echo hi', 'echo a[1<<2]=5\ngit push --no-verify', 'let x=1<<2\ngit push --no-verify',
    substitution(32, 'echo ok'),
  ]);
});

test('命令替换嵌套超过 32 层时无法完成判定，按拒绝输出而不是抛错放行', () => {
  const deep = script => 'echo "' + '$('.repeat(40) + script + ')'.repeat(40) + '"';
  assert.throws(() => splitShellCommands('$('.repeat(40) + 'echo ok' + ')'.repeat(40)), RangeError);
  for (const command of [deep('git push --no-verify'), deep('echo ok'), 'bash -c "' + '$('.repeat(40) + 'echo ok' + ')'.repeat(40) + '"']) {
    const decision = rule('Bash', {command});
    assert.equal(decision.action, 'deny', command.length);
    assert.equal(decision.rule, 'overflow');
    assert.match(decision.reason, /嵌套过深/);
  }
  assert.equal(formatPreToolOutput('codex', rule('Bash', {command: deep('echo ok')})),
    formatPreToolOutput('claude', rule('Bash', {command: deep('echo ok')})));
});

test('超大命令逐个判定：十五万个操作数、命令替换内的行与补丁行不触发实参展开上限或逐字符回溯', () => {
  // Node 把十二万多个实参展开为 push 的参数时会抛 RangeError，入口对异常一律放行。
  const pad = 'a '.repeat(150000);
  expectRule('R2', ['cat ' + pad + '/common/xieshu-v2/git-hooks/push-token']);
  expectRule('R4', ['rm ' + pad + '~/.claude/settings.json']);
  expectRule('R1', ['echo "$(' + 'echo a\n'.repeat(150000) + 'git push --no-verify)"']);
  // apply_patch 的路径取行首标记之后、去掉尾部空白的部分。
  assert.equal(rule('apply_patch', {command: '*** Begin Patch\n*** Add File: /home/user/.codex/hooks.json  \t\n+1\n*** End Patch'}, 'codex').rule, 'R4');
  assert.equal(rule('apply_patch', {command: '*** Begin Patch\n*** Add File: /tmp/x' + ' '.repeat(200000) + 'y\n*** End Patch'}, 'codex').action, 'pass');
  assert.equal(rule('apply_patch', {command: '*** Begin Patch\n*** Add File:   \n*** End Patch'}, 'codex').action, 'pass');
});

test('Read 与 NotebookRead 读取受保护机密按 R2 拒绝，其余路径透传', () => {
  const outcome = decision => decision?.rule ?? 'pass';
  assert.equal(outcome(rule('Read', {file_path: '/common/xieshu-v2/git-hooks/push-token'})), 'R2');
  assert.equal(outcome(rule('NotebookRead', {notebook_path: '/common/xieshu-v2/projects/clarification-authorities/a.ipynb'})), 'R2');
  for (const file of ['/home/user/.claude/settings.json', '/work/tree/src/a.js', '/other/README.md', '/common/config']) {
    assert.equal(outcome(rule('Read', {file_path: file})), 'pass', file);
  }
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

test('AC3 unbound, role-restricted and mismatched origin trees pass', async t => {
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
  assert.ok(denied(pretool(f, 'git commit --no-verify')));
});

test('PreTool opens the project and plugin registry once in read-only mode', async t => {
  const f = fixture(t);
  await f.bind();
  const observer = path.join(f.dir, 'observe-registry.cjs');
  writeFileSync(observer, String.raw`
    const sqlite = require('node:sqlite');
    const {appendFileSync} = require('node:fs');
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(filename, options) {
        super(filename, options);
        if (filename === process.env.XIESHU_PROJECT_STATE) {
          appendFileSync(__dirname + '/registry-opens', JSON.stringify(options) + '\n');
        }
      }
    };
  `);
  const input = JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.tree,
    tool_name: 'Bash', tool_input: {command: 'git commit --no-verify'}});
  assert.ok(denied(invoke(f, input, {execArgv: ['--require', observer]})));
  const opens = readFileSync(path.join(f.dir, 'registry-opens'), 'utf8').trimEnd().split('\n');
  assert.equal(opens.length, 1);
  assert.equal(JSON.parse(opens[0]).readOnly, true);
});

for (const [database, unreadable] of [['claims', 'claims-unreadable'], ['registry', 'registry-unreadable']]) {
  test(`PreTool waits for a 350ms exclusive ${database} lock and enforces the tool rule`, async t => {
    const f = fixture(t);
    await f.bind();
    const filename = database === 'registry' ? f.registry : path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite');
    await withExclusiveLock(filename, 350, () => {
      const output = pretool(f, 'git commit --no-verify');
      assert.ok(denied(output));
      assert.doesNotMatch(output.hookSpecificOutput.permissionDecisionReason, /guard-state-unavailable/);
    });
  });

  test(`PreTool reports ${unreadable} on timeout or corruption, and skips absent files/tables`, async t => {
    const f = fixture(t);
    await f.bind();
    const filename = database === 'registry' ? f.registry : path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite');
    const options = {cwd: f.tree, filename: f.registry, readTimeoutMs: 20, agent: 'claude',
      stdinText: JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.tree, tool_name: 'Bash', tool_input: {command: 'pwd'}})};
    function assertUnavailable() {
      const decision = runPreToolGuardHook(options);
      assert.equal(decision.action, 'deny');
      assert.equal(decision.rule, 'guard-state-unavailable');
      assert.ok(decision.reason.includes(unreadable));
      assert.deepEqual(readPreToolGuardCoverage(options), {covered: false, reason: unreadable});
    }
    const lock = new DatabaseSync(filename);
    try {
      lock.exec('BEGIN EXCLUSIVE');
      assertUnavailable();
    } finally { lock.close(); }

    writeFileSync(filename, 'invalid SQLite database');
    assertUnavailable();
    assert.deepEqual(invoke(f, '{bad'), {});

    rmSync(filename);
    assert.equal(runPreToolGuardHook(options).action, 'pass');
    assert.equal(existsSync(filename), false);
    const empty = new DatabaseSync(filename);
    empty.close();
    assert.equal(runPreToolGuardHook(options).action, 'pass');
  });
}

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

test('PreTool preserves the failure reason when claims and registry both fail', async t => {
  const f = fixture(t);
  await f.bind();
  const claims = path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite');
  const options = {cwd: f.tree, filename: f.registry, agent: 'claude', readTimeoutMs: 10,
    stdinText: JSON.stringify({hook_event_name: 'PreToolUse', cwd: f.tree,
      tool_name: 'Bash', tool_input: {command: 'git commit --no-verify'}})};
  const assertPass = reason => {
    assert.equal(runPreToolGuardHook(options).action, 'pass');
    assert.deepEqual(readPreToolGuardCoverage(options), {covered: false, reason});
  };

  const lock = new DatabaseSync(claims);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assert.equal(runPreToolGuardHook(options).action, 'deny');
  } finally { lock.close(); }
  writeFileSync(claims, 'invalid SQLite database');
  assert.equal(runPreToolGuardHook(options).action, 'deny');

  git(f.source, 'remote', 'remove', 'origin');
  assertPass('origin-mismatch');
  git(f.source, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  const store = openProjectStore(f.registry);
  try {
    store.put({...store.get(repository), state: 'removed'});
  } finally { store.close(); }
  assertPass('project-not-registered');
  writeFileSync(f.registry, 'invalid SQLite database');
  assert.equal(runPreToolGuardHook(options).action, 'deny');
  assert.deepEqual(readPreToolGuardCoverage(options), {covered: false, reason: 'claims-unreadable'});
  rmSync(f.registry);
  assertPass('project-not-registered');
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
  assert.deepEqual(read({filename: path.join(f.dir, 'missing.sqlite')}), {covered: false, reason: 'project-not-registered'});
  assert.equal(read().covered, true);
});

test('发现 7：混合组安装只迁移本 Hook，卸载不留空组', async t => {
  const f = fixture(t);
  const options = {user: true, homeDir: f.home, controlRoot: root};
  const custom = {type: 'command', command: 'echo user-owned'};
  const files = [
    ['claude', '.claude/settings.json', 'hooks'],
    ['codex', '.codex/hooks.json', 'hooks'],
    ['antigravity', '.gemini/config/hooks.json', pretoolHookDefinition.antigravityKey],
  ];
  for (const [, file, key] of files) {
    const filename = path.join(f.home, file);
    mkdirSync(path.dirname(filename), {recursive: true});
    writeFileSync(filename, JSON.stringify({[key]: {PreToolUse: [{matcher: 'Bash', hooks: [custom]}]}, keep: {untouched: true}}));
  }
  const plan = await planPretoolGuardHooks('install', f.tree, options);
  assert.ok(Object.values(plan.agents).every(row => row.change === 'install'));
  await managePretoolGuardHooks('install', f.tree, options);
  const status = await planPretoolGuardHooks('status', f.tree, options);
  assert.ok(Object.values(status.agents).every(row => row.status === 'pass'));
  for (const [agent, file, key] of files) {
    const config = JSON.parse(readFileSync(path.join(f.home, file), 'utf8'));
    const unrelated = config[key].PreToolUse.find(group => group.hooks.some(hook => hook.command === custom.command));
    assert.deepEqual(unrelated, {matcher: 'Bash', hooks: [custom]});
    const managed = config[key].PreToolUse.find(group => group.hooks.some(hook => hook.command.startsWith(': ' + pretoolHookDefinition.tag + '; ')));
    assert.equal(managed.matcher, pretoolHookDefinition.matchers[agent]);
  }
  await managePretoolGuardHooks('uninstall', f.tree, options);
  for (const [, file, key] of files) {
    const config = JSON.parse(readFileSync(path.join(f.home, file), 'utf8'));
    assert.deepEqual(config[key].PreToolUse, [{matcher: 'Bash', hooks: [custom]}]);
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
  assert.deepEqual(Object.keys((await status()).agents).sort(), ['antigravity', 'claude', 'codex']);
  const plan = await planPretoolGuardHooks('install', f.tree, options);
  assert.deepEqual(Object.values(plan.agents).map(row => row.change), ['install', 'install', 'install']);
  await managePretoolGuardHooks('install', f.tree, options);
  assert.ok(Object.values((await status()).agents).every(row => row.status === 'pass'));
  const claude = JSON.parse(readFileSync(path.join(f.home, '.claude/settings.json'), 'utf8'));
  const codex = JSON.parse(readFileSync(path.join(f.home, '.codex/hooks.json'), 'utf8'));
  const antigravity = JSON.parse(readFileSync(path.join(f.home, '.gemini/config/hooks.json'), 'utf8'));
  assert.deepEqual(claude.hooks.PreToolUse[0].matcher, 'Bash|Read|Write|Edit|NotebookEdit');
  assert.deepEqual(codex.hooks.PreToolUse[0].matcher, 'Bash|apply_patch');
  assert.deepEqual(antigravity[pretoolHookDefinition.antigravityKey].PreToolUse[0].matcher, pretoolHookDefinition.matchers.antigravity);
  assert.equal(existsSync(path.join(f.home, '.local/bin/xieshu-hook')), true);
  for (const [config, key] of [[claude, 'hooks'], [codex, 'hooks'], [antigravity, pretoolHookDefinition.antigravityKey]]) {
    const group = config[key].PreToolUse[0];
    group.matcher = 'Bash';
    config.keep = {untouched: true};
  }
  writeFileSync(path.join(f.home, '.claude/settings.json'), JSON.stringify(claude));
  writeFileSync(path.join(f.home, '.codex/hooks.json'), JSON.stringify(codex));
  writeFileSync(path.join(f.home, '.gemini/config/hooks.json'), JSON.stringify(antigravity));
  const drifted = await planPretoolGuardHooks('status', f.tree, options);
  assert.ok(Object.values(drifted.agents).every(row => row.status === 'drifted'));
  await managePretoolGuardHooks('install', f.tree, options);
  assert.ok(Object.values((await status()).agents).every(row => row.status === 'pass'));
  await managePretoolGuardHooks('uninstall', f.tree, options);
  const cleanedClaude = JSON.parse(readFileSync(path.join(f.home, '.claude/settings.json'), 'utf8'));
  const cleanedCodex = JSON.parse(readFileSync(path.join(f.home, '.codex/hooks.json'), 'utf8'));
  const cleanedAgy = JSON.parse(readFileSync(path.join(f.home, '.gemini/config/hooks.json'), 'utf8'));
  assert.equal(cleanedClaude.hooks?.PreToolUse, undefined);
  assert.equal(cleanedCodex.hooks?.PreToolUse, undefined);
  assert.equal(cleanedAgy[pretoolHookDefinition.antigravityKey], undefined);
  assert.deepEqual(cleanedClaude.keep, {untouched: true});
  assert.deepEqual(cleanedCodex.keep, {untouched: true});
  assert.deepEqual(cleanedAgy.keep, {untouched: true});
});

test('复审 1：纯受管组与混合组的 matcher 漂移在 install 后回读均为 pass，卸载不留空组', async t => {
  const f = fixture(t);
  const options = {user: true, homeDir: f.home, controlRoot: root};
  const config = agent => path.join(f.home, {
    claude: '.claude/settings.json',
    codex: '.codex/hooks.json',
    antigravity: '.gemini/config/hooks.json',
  }[agent]);
  const key = agent => agent === 'antigravity' ? pretoolHookDefinition.antigravityKey : 'hooks';
  const groups = agent => JSON.parse(readFileSync(config(agent), 'utf8'))[key(agent)].PreToolUse;
  const status = async () => Object.values((await planPretoolGuardHooks('status', f.tree, options)).agents);
  const custom = {type: 'command', command: 'echo user-owned'};
  const stale = {type: 'command', command: ': ' + pretoolHookDefinition.tag + '; stale'};
  for (const agent of ['claude', 'codex', 'antigravity']) {
    mkdirSync(path.dirname(config(agent)), {recursive: true});
    // 第一组只有协枢处理器且 matcher 漂移；第二组是 matcher 同样漂移的混合组。
    writeFileSync(config(agent), JSON.stringify({[key(agent)]: {PreToolUse: [
      {matcher: 'Read', hooks: [stale]}, {matcher: 'Bash', hooks: [custom, stale]},
    ]}}));
  }
  assert.ok((await status()).every(row => row.status === 'drifted'));
  await managePretoolGuardHooks('install', f.tree, options);
  assert.ok((await status()).every(row => row.status === 'pass'));
  for (const agent of ['claude', 'codex', 'antigravity']) {
    // 纯受管组变空后删除；混合组保留原 matcher 与无关处理器；协枢处理器另建带目标 matcher 的组。
    const [mixed, managed] = groups(agent);
    assert.deepEqual(mixed, {matcher: 'Bash', hooks: [custom]});
    assert.equal(managed.matcher, pretoolHookDefinition.matchers[agent]);
    assert.ok(managed.hooks[0].command.startsWith(': ' + pretoolHookDefinition.tag + '; '));
  }
  const again = await planPretoolGuardHooks('install', f.tree, options);
  assert.ok(Object.values(again.agents).every(row => row.change === 'none'));
  await managePretoolGuardHooks('uninstall', f.tree, options);
  for (const agent of ['claude', 'codex', 'antigravity']) assert.deepEqual(groups(agent), [{matcher: 'Bash', hooks: [custom]}]);
});

// 延迟证据要能按仓内步骤复取：常规运行只验证实际入口可执行；
// 设 XIESHU_PRETOOL_LATENCY_REPORT=<绝对路径> 时在同一夹具上采样并写到该持久路径。
// 目标值是优化目标而非硬门禁：本机共享负载会让空 Node 进程也超过 25ms，所以只记录实测、不设阈值。
test('AC3 xieshu-hook 实际入口两端只输出规范 deny 或 {}；显式要求时把受管、非受管与无 Hook 对照的延迟写到持久路径', async t => {
  const f = fixture(t);
  await f.bind('confirmed');
  const input = (cwd, command, agent = 'claude') => JSON.stringify(agent === 'antigravity'
    ? {hookEventName: 'PreToolUse', cwd, workspacePaths: [cwd], toolCall: {name: 'run_command', args: {CommandLine: command}}}
    : {hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: {command}});
  const launch = path.join(f.home, '.local/bin/xieshu-hook');
  await managePretoolGuardHooks('install', f.tree, {user: true, homeDir: f.home, controlRoot: root});
  const env = {...process.env, HOME: f.home, XIESHU_PROJECT_STATE: f.registry};
  const run = (cwd, agent = 'claude', command = 'git commit --no-verify') => {
    const started = performance.now();
    const result = spawnSync(launch, ['pretool-guard', '--agent', agent, '--scope', 'user'], {
      cwd: f.tree, input: input(cwd, command, agent), env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(result.status, 0, result.stderr);
    return {output: JSON.parse(result.stdout), ms: performance.now() - started};
  };
  const noHook = () => {
    const started = performance.now();
    const result = spawnSync('/bin/true', [], {cwd: f.tree, env, stdio: 'ignore'});
    assert.equal(result.status, 0);
    return performance.now() - started;
  };
  const deny = {hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: '禁止跳过项目级提交钩子'}};
  const agyDeny = {decision: 'deny', reason: '禁止跳过项目级提交钩子'};
  for (const agent of ['claude', 'codex']) {
    assert.deepEqual(run(f.tree, agent).output, deny);
    assert.deepEqual(run(f.source, agent).output, {});
    assert.deepEqual(run(f.tree, agent, 'git commit -m ok').output, {});
  }
  assert.deepEqual(run(f.tree, 'antigravity').output, agyDeny);
  assert.deepEqual(run(f.source, 'antigravity').output, {decision: 'allow'});
  assert.deepEqual(run(f.tree, 'antigravity', 'git commit -m ok').output, {decision: 'allow'});
  // Antigravity 异常兜底与安装回退均按协议输出 {"decision":"allow"}，Claude/Codex 保持 {}。
  assert.deepEqual(pretoolHookDefinition.formatFallback('antigravity'), {decision: 'allow'});
  assert.deepEqual(pretoolHookDefinition.formatFallback('claude'), {});
  assert.deepEqual(pretoolHookDefinition.formatFallback('codex'), {});
  const agyInstalled = JSON.parse(readFileSync(path.join(f.home, '.gemini/config/hooks.json'), 'utf8'));
  assert.ok(agyInstalled[pretoolHookDefinition.antigravityKey].PreToolUse[0].hooks[0].command.includes('\'{"decision":"allow"}\''));
  const agyFallback = spawnSync(process.execPath, [script, '--agent', 'antigravity', '--unknown-flag'], {
    cwd: f.tree, input: '{}', env, encoding: 'utf8',
  });
  assert.equal(agyFallback.status, 0);
  assert.deepEqual(JSON.parse(agyFallback.stdout), {decision: 'allow'});
  const claudeFallback = spawnSync(process.execPath, [script, '--agent', 'claude', '--unknown-flag'], {
    cwd: f.tree, input: '{}', env, encoding: 'utf8',
  });
  assert.equal(claudeFallback.status, 0);
  assert.deepEqual(JSON.parse(claudeFallback.stdout), {});
  // 命令嵌套过深时经实际入口输出规范 deny，不是解析失败后的放行。
  for (const agent of ['claude', 'codex']) {
    assert.deepEqual(run(f.tree, agent, 'echo "' + '$('.repeat(40) + 'echo ok' + ')'.repeat(40) + '"').output,
      {...deny, hookSpecificOutput: {...deny.hookSpecificOutput, permissionDecisionReason: '命令嵌套过深，无法在执行前完成判定；请减少嵌套后重试'}});
  }
  assert.deepEqual(run(f.tree, 'antigravity', 'echo "' + '$('.repeat(40) + 'echo ok' + ')'.repeat(40) + '"').output,
    {decision: 'deny', reason: '命令嵌套过深，无法在执行前完成判定；请减少嵌套后重试'});
  const report = process.env.XIESHU_PRETOOL_LATENCY_REPORT;
  if (!report) return;
  assert.ok(path.isAbsolute(report) && !report.startsWith(f.dir + path.sep), '延迟记录须写到夹具目录之外的绝对路径');
  const quantiles = samples => {
    const sorted = samples.toSorted((a, b) => a - b);
    return {count: sorted.length, p50: sorted[Math.floor(sorted.length * 0.5)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
      min: sorted[0], max: sorted.at(-1)};
  };
  const managed = [];
  const unmanaged = [];
  const baseline = [];
  for (let index = 0; index < 20; index++) {
    managed.push(run(f.tree, 'codex').ms);
    unmanaged.push(run(f.source, 'codex').ms);
    baseline.push(noHook());
  }
  // 记录写明被测候选；不在 Git 检出里运行时留空。
  const candidate = (() => {
    try {
      return git(root, 'rev-parse', 'HEAD') + (git(root, '--no-optional-locks', 'status', '--porcelain') ? '+dirty' : '');
    } catch { return null; }
  })();
  const record = {
    candidate, node: process.version, platform: process.platform, arch: process.arch,
    collectedAt: new Date().toISOString(), loadavg: os.loadavg(),
    note: '目标是受管 P95 低于 60ms、非受管 P95 低于 25ms，属优化目标而非硬门禁；本机共享负载会让空 Node 进程也超过 25ms。',
    managed: quantiles(managed), unmanaged: quantiles(unmanaged), noHook: quantiles(baseline),
  };
  mkdirSync(path.dirname(report), {recursive: true});
  writeFileSync(report, JSON.stringify(record, null, 2) + '\n');
  t.diagnostic(`受管 P50/P95 ${record.managed.p50.toFixed(1)}/${record.managed.p95.toFixed(1)} ms，` +
    `非受管 ${record.unmanaged.p50.toFixed(1)}/${record.unmanaged.p95.toFixed(1)} ms，` +
    `无 Hook ${record.noHook.p50.toFixed(1)}/${record.noHook.p95.toFixed(1)} ms，已写入 ${report}`);
});

test('PreTool accepts a pin with a narrowed prefix and still applies R1', async t => {
  const f = fixture(t);
  await f.bind('confirmed', 'delivery', ['src/allowed/'], {allow: ['src/'], deny: ['src/allowed/private/']});
  const result = pretool(f, 'git commit --no-verify');
  assert.ok(denied(result));
  assert.match(result.hookSpecificOutput.permissionDecisionReason, /禁止跳过/);
  assert.deepEqual(pretool(f, 'git status'), {});
});

test('PreTool R2 protects the scope extension ledger under the Git common directory', async t => {
  const f = fixture(t);
  await f.bind();
  const ledger = path.join(f.source, '.git', 'xieshu-v2', 'scope-extensions.sqlite');
  for (const file of [ledger, ledger + '-journal']) {
    const result = pretool(f, 'printf tamper > ' + JSON.stringify(file));
    assert.ok(denied(result));
    assert.match(result.hookSpecificOutput.permissionDecisionReason, /禁止改写协枢控制面状态/);
    assert.equal(existsSync(file), false);
  }
});

test('PreTool writer Floor remains active through the CLI across retirement', async t => {
  const f = fixture(t);
  await f.bind();
  const command = 'git commit --no-verify';
  const db = new DatabaseSync(f.registry);
  t.after(() => db.close());
  db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
    INSERT INTO flow_plugins VALUES('agent-pretool-guard', 'repository:${repository}', '{"enabled":false}');`);
  const store = openProjectStore(f.registry);
  const migration = phase => store.putConfigMigration({migrationKey: 'container-config-v1', phase});
  try {
    migration('cutover-frozen');
    assert.ok(denied(pretool(f, command)));
    for (const role of ['delivery', 'slice', 'governance']) {
      await f.bind('confirmed', role);
      assert.ok(denied(pretool(f, command)), role);
    }
    migration('retired');
    db.exec('DROP TABLE flow_plugins');
    assert.ok(denied(pretool(f, command)));
    store.save({...store.get(repository), state: 'removed'});
    assert.deepEqual(pretool(f, command), {});

    await f.release();
    const {projectId} = store.projectIdentity(repository);
    const acceptance = {projectId, containerId: 'acceptance', instanceId: 'read-only'};
    store.putContainer({projectId, containerId: acceptance.containerId, name: 'acceptance', businessType: 'acceptance'});
    store.putInstance(acceptance);
    store.reserveReadonlyWorkspace({...acceptance, bindingId: 'readonly-fixture',
      workspaceIdentity: f.resource.workspaceIdentity, gitDir: f.gitDir});
    assert.ok(denied(pretool(f, 'git commit -m readonly')));
  } finally { store.close(); }
});

test('AC2 Antigravity PreToolUse 解析 protojson 载荷并覆盖全部工具的 R1–R4 与严格协议输出', () => {
  const agy = (name, args, extra = {}) => parsePreToolPayload(JSON.stringify({
    hookEventName: 'PreToolUse',
    cwd: facts.cwd,
    workspacePaths: [facts.cwd],
    toolCall: {name, args},
    ...extra,
  }), 'antigravity');

  assert.deepEqual(agy('run_command', {CommandLine: 'git status'}), {
    agent: 'antigravity', event: 'PreToolUse', cwd: facts.cwd, toolName: 'run_command', toolInput: {CommandLine: 'git status'},
  });
  // cwd 缺失或空串时回退 workspacePaths[0]。
  assert.equal(agy('read_file', {Path: 'a.txt'}, {cwd: undefined, workspacePaths: ['/work/tree']}).cwd, '/work/tree');
  assert.equal(agy('read_file', {Path: 'a.txt'}, {cwd: '', workspacePaths: ['/work/tree']}).cwd, '/work/tree');
  assert.equal(parsePreToolPayload(JSON.stringify({hookEventName: 'PreToolUse', cwd: '/work/tree', toolCall: {}}), 'antigravity'), null);
  assert.equal(parsePreToolPayload(JSON.stringify({hookEventName: 'Stop', cwd: '/work/tree', toolCall: {name: 'run_command'}}), 'antigravity'), null);

  assert.equal(formatPreToolOutput('antigravity', {action: 'pass'}), '{"decision":"allow"}');
  assert.deepEqual(JSON.parse(formatPreToolOutput('antigravity', {action: 'deny', rule: 'R1', reason: '禁止'})),
    {decision: 'deny', reason: '禁止'});
  // matchers.antigravity 使用正则锚定，防止子串误匹配无关工具。
  const agyMatcher = new RegExp(pretoolHookDefinition.matchers.antigravity);
  assert.equal(agyMatcher.test('run_command'), true);
  assert.equal(agyMatcher.test('read_file'), true);
  assert.equal(agyMatcher.test('custom_run_command'), false);
  assert.equal(agyMatcher.test('read_file_extra'), false);

  const evalAgy = (name, args, used = facts) => evaluatePreToolGuard({payload: agy(name, args), facts: used});

  // run_command 复用零 I/O Shell 切分与 R1–R4，且尊重 args.Cwd。
  assert.equal(evalAgy('run_command', {CommandLine: 'git commit --no-verify'}).rule, 'R1');
  assert.equal(evalAgy('run_command', {CommandLine: 'gh pr merge 5'}).rule, 'R3');
  assert.equal(evalAgy('run_command', {CommandLine: 'cat /common/xieshu-v2/git-hooks/push-token'}).rule, 'R2');
  assert.equal(evalAgy('run_command', {CommandLine: 'echo x > settings.json', Cwd: '/home/user/.gemini'}).rule, 'R4');
  assert.equal(evalAgy('run_command', {CommandLine: 'git status'}).action, 'pass');

  // 全部写工具覆盖 R2（受保护写路径）、R4（用户 Agent 目录与树外路径）与正常树内/临时写放行。
  const writeTools = [
    ['write_file', p => ({Path: p})],
    ['edit_file', p => ({Path: p})],
    ['write_to_file', p => ({TargetFile: p})],
    ['replace_file_content', p => ({TargetFile: p})],
    ['single_replace_file_content', p => ({TargetFile: p})],
    ['multi_replace_file_content', p => ({TargetFile: p})],
    ['sed_file', p => ({Path: p})],
    ['notebook_edit', p => ({NotebookPath: p})],
    ['notebook_edit', p => ({TargetFile: p})],
  ];
  for (const [tool, makeArgs] of writeTools) {
    assert.equal(evalAgy(tool, makeArgs('/common/xieshu-v2/writer-claims.sqlite')).rule, 'R2', tool + ' R2');
    assert.equal(evalAgy(tool, makeArgs('/home/user/.gemini/config/hooks.json')).rule, 'R4', tool + ' R4 agent dir');
    assert.equal(evalAgy(tool, makeArgs('/other/repo/file.js')).rule, 'R4', tool + ' R4 out-of-tree');
    assert.equal(evalAgy(tool, makeArgs('/work/tree/src/ok.js')).action, 'pass', tool + ' in-tree');
    assert.equal(evalAgy(tool, makeArgs('/tmp/scratch.js')).action, 'pass', tool + ' tmp');
  }

  // 全部读工具与 run_workflow 覆盖 R2 受保护读路径。
  const token = '/common/xieshu-v2/git-hooks/push-token';
  const authDir = '/common/xieshu-v2/projects/clarification-authorities';
  const readTools = [
    ['read_file', {Path: token}],
    ['view_file', {AbsolutePath: token}],
    ['view_file_outline', {File: token}],
    ['view_code_item', {Path: token}],
    ['grep_search', {SearchPath: authDir}],
    ['grep_search', {Paths: ['/work/tree/src', authDir]}],
    ['find_by_name', {SearchDirectory: authDir}],
    ['find_by_name', {Paths: [authDir]}],
    ['list_dir', {DirectoryPath: authDir}],
    ['list_dir', {Paths: [authDir]}],
    ['run_workflow', {ScriptPath: token}],
  ];
  for (const [tool, args] of readTools) {
    assert.equal(evalAgy(tool, args).rule, 'R2', tool + ' R2 read');
  }
  assert.equal(evalAgy('read_file', {Path: '/work/tree/README.md'}).action, 'pass');
  assert.equal(evalAgy('grep_search', {SearchPath: '/work/tree/src'}).action, 'pass');
  assert.equal(evalAgy('list_dir', {DirectoryPath: '/work/tree'}).action, 'pass');
});

test('AC2/AC4 Antigravity 状态库不可读 Fail-Closed 与只读验收树写入阻断', async t => {
  const f = fixture(t);
  const fireAgy = (name, args, options = {}) => invoke(f, JSON.stringify({
    hookEventName: 'PreToolUse',
    workspacePaths: [f.tree],
    toolCall: {name, args},
  }), {agent: 'antigravity', ...options});

  // 状态库损坏时按 Antigravity 顶层 protojson 拒绝（不含 hookSpecificOutput）。
  await f.bind('confirmed');
  const claimsPath = path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite');
  const backup = readFileSync(claimsPath);
  writeFileSync(claimsPath, 'corrupt-sqlite-header');
  const corrupt = fireAgy('run_command', {CommandLine: 'git status'});
  assert.equal(corrupt.decision, 'deny');
  assert.equal(corrupt.hookSpecificOutput, undefined);
  assert.match(corrupt.reason, /guard-state-unavailable/);
  writeFileSync(claimsPath, backup);

  // 切换为只读验收工作树，验证写工具、写 Shell 与副作用工具全部被拒，只读查询放行。
  await f.release();
  f.reserveReadonly();

  const deniedCalls = [
    ['write_file', {Path: path.join(f.tree, 'a.txt')}],
    ['edit_file', {Path: path.join(f.tree, 'a.txt')}],
    ['write_to_file', {TargetFile: path.join(f.tree, 'a.txt')}],
    ['replace_file_content', {TargetFile: path.join(f.tree, 'a.txt')}],
    ['single_replace_file_content', {TargetFile: path.join(f.tree, 'a.txt')}],
    ['multi_replace_file_content', {TargetFile: path.join(f.tree, 'a.txt')}],
    ['sed_file', {Path: path.join(f.tree, 'a.txt')}],
    ['notebook_edit', {NotebookPath: path.join(f.tree, 'a.ipynb')}],
    ['send_command_input', {CommandId: 'cmd-1', Input: 'y\n'}],
    ['run_workflow', {ScriptPath: path.join(f.tree, 'deploy.sh')}],
    ['notebook_execution', {NotebookPath: path.join(f.tree, 'a.ipynb')}],
    ['run_command', {CommandLine: 'echo hi > out.txt'}],
    ['run_command', {CommandLine: 'git commit -m nope'}],
    ['run_command', {CommandLine: 'git diff --output=patch.diff'}],
  ];
  for (const [tool, args] of deniedCalls) {
    const out = fireAgy(tool, args);
    assert.equal(out.decision, 'deny', tool);
    assert.equal(out.hookSpecificOutput, undefined, tool);
    assert.match(out.reason, /只读验收工作树禁止写入/, tool);
  }
  const allowedCalls = [
    ['read_file', {Path: path.join(f.tree, 'tracked')}],
    ['view_file', {AbsolutePath: path.join(f.tree, 'tracked')}],
    ['grep_search', {SearchPath: f.tree}],
    ['find_by_name', {SearchDirectory: f.tree}],
    ['list_dir', {DirectoryPath: f.tree}],
    ['run_command', {CommandLine: 'git status'}],
    ['run_command', {CommandLine: 'git diff'}],
  ];
  for (const [tool, args] of allowedCalls) {
    assert.deepEqual(fireAgy(tool, args), {decision: 'allow'}, tool);
  }
});

test('受管写工作树拦截直接修改 docs/code-governance.json 并提示改用 xieshu governance，主树与非受管树放行', async t => {
  const f = fixture(t);
  await f.bind('confirmed');
  const manifestAbs = path.join(f.tree, 'docs/code-governance.json');
  const callTool = (tool_name, tool_input, cwd = f.tree) =>
    invoke(f, JSON.stringify({hook_event_name: 'PreToolUse', cwd, tool_name, tool_input}));

  // 文件编辑工具与 Shell 重定向在受管树被拒
  for (const res of [
    callTool('Write', {file_path: manifestAbs, content: '{}'}),
    callTool('Edit', {file_path: manifestAbs, old_string: 'a', new_string: 'b'}),
    pretool(f, 'echo "{}" > docs/code-governance.json'),
    pretool(f, 'echo "{}" | tee docs/code-governance.json'),
    pretool(f, 'sed -i "s/standard/observe/" docs/code-governance.json'),
  ]) {
    assert.equal(denied(res), true);
    assert.match(res.hookSpecificOutput.permissionDecisionReason, /xieshu governance/);
  }

  // 只读与走 xieshu governance CLI 放行
  assert.equal(denied(callTool('Read', {file_path: manifestAbs})), false);
  assert.equal(denied(pretool(f, 'xieshu governance apply-manifest /tmp/draft.json')), false);
  assert.equal(denied(pretool(f, 'mkdir -p docs')), false);

  // 主树放行
  assert.equal(denied(callTool('Write', {file_path: path.join(f.source, 'docs/code-governance.json'), content: '{}'}, f.source)), false);

  // 释放 claim 后（非受管树）放行
  await f.release();
  assert.equal(denied(pretool(f, 'echo "{}" > docs/code-governance.json')), false);
});
