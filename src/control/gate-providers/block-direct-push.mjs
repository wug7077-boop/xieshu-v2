import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hookStatus, observeHook, ruleReason } from '../gate-health.mjs';
import { caseResult, probeFailure } from '../gate-smoke.mjs';
import { precommitGate } from '../precommit-gate.mjs';
import { openFixture, precommitSmoke, smokeGit, smokeGitEnv } from '../precommit-smoke.mjs';
import { defineGate } from './index.mjs';

const rule = 'block-direct-push';
const notes = {
  pending: '推送阻断已启用：普通 git push 会被 pre-push 拒绝，等待真实执行证据。',
  disabled: '推送阻断已停用，直接 git push 不再被拦截。',
  uninstalled: '未安装 pre-push 阻断，直接 git push 不受拦截。',
};

/** 只读核对工作树的推送规则、pre-push 脚本与放行令牌是否一致；令牌内容不读出。 */
async function health(context) {
  try {
    const {target, status} = await observeHook(context);
    const state = hookStatus({...status.rules[rule], reason: status.reason});
    return {status: state, detail: ruleReason(status, rule) ?? notes[state], observedAt: new Date().toISOString(),
      evidence: {target, hook: status}};
  } catch (error) {
    return {status: 'error', detail: '只读探针无法核对直接推送阻断：' + error.message, observedAt: new Date().toISOString()};
  }
}

/** 隔离裸仓：受管树的直接推送被拦且远端零写入，平台形态的令牌推送放行，兄弟树不受影响。 */
async function pushCases(root) {
  const {target, expectedCommon} = await openFixture(root);
  const enabled = await precommitGate('enable', {target, expectedCommon, rules: [rule]}, smokeGit);
  try {
    await mkdir(path.join(target, 'src'), {recursive: true});
    await writeFile(path.join(target, 'src/candidate.mjs'), 'export const candidate = 1;\n');
    await smokeGit(target, ['add', '--', 'src/candidate.mjs']);
    await smokeGit(target, ['commit', '-m', 'candidate']);
    const head = await smokeGit(target, ['rev-parse', 'HEAD']);
    const remote = path.join(root, 'remote.git');
    await smokeGit(root, ['init', '--bare', '--template=', remote]);
    await smokeGit(target, ['remote', 'add', 'origin', remote]);
    const branch = 'xieshu/smoke';
    const refs = () => smokeGit(remote, ['for-each-ref', '--format=%(refname)']);
    const push = (cwd, name, token) => {
      const result = spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/' + name], {cwd, encoding: 'utf8',
        env: {...smokeGitEnv(), ...(token && {XIESHU_PUSH_TOKEN: token})}});
      return {...result, text: result.stderr + result.stdout};
    };
    const refused = result => result.status === 1 &&
      result.text.includes('{"status":"blocked","rule":"' + rule + '"}') && result.text.includes('不接受直接 git push');
    const direct = push(target, branch);
    const cases = [caseResult('受管树直接 git push 被阻断，远端零写入', 'hit',
      refused(direct) && !await refs(), direct.text.trim())];
    // 令牌只存在于工作树私有目录；比对经环境变量进行，与平台受控发布的形态一致。
    const token = (await readFile(path.join(path.dirname(enabled.managedHookFile), 'push-token'), 'utf8')).trim();
    const wrong = push(target, 'wrong-token', '0'.repeat(64));
    cases.push(caseResult('错误令牌的推送同样被阻断', 'hit', refused(wrong) && !await refs(), wrong.text.trim()));
    const controlled = push(target, branch, token);
    cases.push(caseResult('受控令牌推送正常放行', 'miss', controlled.status === 0 &&
      await smokeGit(remote, ['rev-parse', 'refs/heads/' + branch]) === head, controlled.text.trim()));
    const sibling = push(path.join(root, 'sibling'), 'sibling');
    cases.push(caseResult('兄弟工作树的推送不受影响', 'miss', sibling.status === 0 &&
      (await refs()).split('\n').toSorted().join(',') === 'refs/heads/sibling,refs/heads/' + branch, sibling.text.trim()));
    return cases;
  } finally {
    await precommitGate('uninstall', {target, expectedCommon}, smokeGit);
  }
}

export default defineGate({
  id: rule,
  name: 'Block Direct Push · 直接推送阻断',
  purpose: '受管工作树拒绝直接 git push，候选只由平台持工作树私有令牌受控发布。',
  timings: [{at: 'publish', effect: '拒绝本地 git push，远端分支不会出现该候选；平台读取工作树私有令牌后经环境变量放行',
    records: 'git push 的标准错误与退出码；无长期执行记录'}],
  health,
  async smoke() {
    let fixture;
    try {
      fixture = await precommitSmoke('init');
      const cases = await pushCases(fixture.root);
      return {verdict: cases.every(item => item.outcome === 'as-expected') ? 'passed' : 'failed',
        scope: '隔离的临时 Git 仓库、链接工作树与本地裸仓；不接触真实登记、远程 GitHub 或现有 Run', cases,
        cleanup: '已卸载临时 hook 并删除临时仓库与裸仓', checkedAt: new Date().toISOString()};
    } catch (error) {
      return {verdict: 'error', scope: '隔离的临时 Git 仓库与本地裸仓', cases: [probeFailure('夹具', 'hit', error)],
        cleanup: '临时仓库由 finally 清理', checkedAt: new Date().toISOString()};
    } finally {
      if (fixture) await rm(fixture.root, {recursive: true, force: true});
    }
  },
});
