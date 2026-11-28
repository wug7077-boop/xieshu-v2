import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openWriterClaims } from '../agents/writer-claims.mjs';
import { bindWorktreeScope } from '../domain/path-policy.mjs';
import { probeFailure, smokeFixture, smokeGit } from './gate-smoke.mjs';
import { openProjectStore } from './project-store.mjs';

const hook = fileURLToPath(new URL('../../bin/stop-guard-hook.mjs', import.meta.url));
const workflowId = 'smoke-delivery';
const repository = 'fixture/stop-guard';
const scope = '临时 Git 链接工作树、SQLite 登记与 writer claims、用户目录，实际执行控制端 Codex Stop 入口，客户端事件由夹具提供';

async function runCases({ root, main, target, sibling }) {
  const home = path.join(root, 'home');
  const statePath = path.join(root, 'registry.sqlite');
  await mkdir(home);
  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository }, state: 'active' });
  } finally {
    store.close();
  }
  await smokeGit(main, ['remote', 'add', 'origin', 'https://github.com/' + repository + '.git']);
  const base = await smokeGit(target, ['rev-parse', 'HEAD']);
  // 按派工口径登记两棵交付树的 confirmed claim 与任务绑定。
  const claims = await openWriterClaims(main);
  try {
    for (const tree of [target, sibling]) {
      const name = path.basename(tree);
      const claim = { repository, gitDir: await smokeGit(tree, ['rev-parse', '--absolute-git-dir']),
        workspaceIdentity: 'wt2:' + name, workflowId, sliceId: 'delivery', operationId: 'smoke-' + name,
        scopeDigest: 'a'.repeat(64), binding: { role: 'delivery', baseSha: base, pathPolicy: bindWorktreeScope(repository, workflowId) } };
      claims.acquire(claim);
      claims.beginLaunch(claim);
      claims.confirmLaunch(claim, 'smoke-session');
    }
  } finally {
    claims.close();
  }
  await smokeGit(target, ['commit', '--allow-empty', '-m', 'Fixture candidate']);
  const head = await smokeGit(target, ['rev-parse', 'HEAD']);
  const candidate = 'XIESHU_CANDIDATE ' + workflowId + ' ' + head;
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    XIESHU_PROJECT_STATE: statePath };

  function check(name, tree, text, reason) {
    const input = JSON.stringify({ cwd: tree, session_id: name, last_assistant_message: text });
    const result = spawnSync(process.execPath, [hook, '--agent', 'codex', '--scope', 'user'], {
      cwd: tree, env, encoding: 'utf8', input, timeout: 10000,
    });
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr || 'Stop 进程异常退出');
    const response = JSON.parse(result.stdout);
    const expected = reason ? 'hit' : 'miss';
    let actual = 'unknown';
    if (response?.decision === 'block') actual = 'hit';
    else if (JSON.stringify(response) === '{}') actual = 'miss';
    const passed = actual === expected && (!reason || response.reason?.includes(reason));
    return { case: name, expected, actual, outcome: passed ? 'as-expected' : 'unexpected', detail: result.stdout.trim() };
  }
  const dirty = path.join(target, 'untracked.txt');
  await writeFile(dirty, 'uncommitted\n');
  const cases = [
    check('脏工作树阻断', target, candidate, '?? untracked.txt'),
    check('XIESHU_BLOCKED 在脏树放行', target, 'XIESHU_BLOCKED ' + workflowId + ' 前提失效'),
  ];
  await rm(dirty);
  cases.push(
    check('候选末行格式错误阻断', target, candidate + ' 完成', '交卷末行须是裸文本'),
    check('候选 SHA 漂移阻断', target, 'XIESHU_CANDIDATE ' + workflowId + ' ' + base, '候选 SHA 应为当前 HEAD'),
    check('合规候选放行', target, candidate),
  );
  // 保留 claim、绑定和登记库，只将夹具的 origin 改为未登记项目。
  await smokeGit(main, ['remote', 'set-url', 'origin', 'https://github.com/fixture/unregistered.git']);
  cases.push(check('未登记项目的绑定树放行', sibling, '缺少交卷标记'));
  return cases;
}

export async function smokeStopGuard() {
  let fixture;
  try {
    fixture = await smokeFixture();
    const cases = await runCases(fixture);
    return { verdict: cases.every(item => item.outcome === 'as-expected') ? 'passed' : 'failed',
      scope, checkedAt: new Date().toISOString(), cases, cleanup: '已删除临时夹具' };
  } catch (error) {
    return { verdict: 'error', scope, checkedAt: new Date().toISOString(),
      cases: [probeFailure('Stop 夹具', 'hit', error)], cleanup: '临时夹具由 finally 清理' };
  } finally {
    if (fixture) await rm(fixture.root, { recursive: true, force: true });
  }
}
