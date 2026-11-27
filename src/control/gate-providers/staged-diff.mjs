import path from 'node:path';
import { rm, writeFile } from 'node:fs/promises';
import { hookStatus, observeHook, ruleReason } from '../gate-health.mjs';
import { attemptCommit, caseResult, probeFailure } from '../gate-smoke.mjs';
import { precommitGate } from '../precommit-gate.mjs';
import { openFixture, precommitSmoke, smokeGit } from '../precommit-smoke.mjs';
import { defineGate } from './index.mjs';

const whitespace = /trailing whitespace/;
const conflict = /leftover conflict marker/;

async function health(context) {
  try {
    const {target, status} = await observeHook(context);
    return {status: hookStatus(status), detail: ruleReason(status) ?? '已按工作树私有配置核对 hook 状态',
      observedAt: new Date().toISOString(), evidence: {target, hook: status}};
  } catch (error) {
    return {status: 'error', detail: '只读探针无法核对提交前门禁：' + error.message, observedAt: new Date().toISOString()};
  }
}

async function commitCases(root) {
  const {target, expectedCommon} = await openFixture(root);
  const options = {target, expectedCommon};
  const sibling = path.join(root, 'sibling');
  await precommitGate('enable', options, smokeGit);
  try {
    const cases = [];
    // 放行的用例报告真实提交成功；阻断的用例报告 hook 的标准错误并确认 HEAD 与暂存区未变。
    const clean = await attemptCommit(target, 'clean.txt', 'clean\n', whitespace);
    cases.push(caseResult('正常暂存放行', 'miss', clean.blocked === false, clean.detail));
    const whitespaceCase = await attemptCommit(target, 'whitespace.txt', 'bad \n', whitespace);
    cases.push(caseResult('行尾空白阻断提交', 'hit', whitespaceCase.blocked && whitespaceCase.unchanged,
      whitespaceCase.detail));
    const conflictCase = await attemptCommit(target, 'conflict.txt', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> other\n', conflict);
    cases.push(caseResult('冲突标记阻断提交', 'hit', conflictCase.blocked && conflictCase.unchanged,
      conflictCase.detail));
    // 未暂存的问题留在工作区：hook 只看暂存内容，同时暂存的干净文件应照常提交。
    await writeFile(path.join(target, 'unstaged.txt'), 'bad \n');
    const staged = await attemptCommit(target, 'staged.txt', 'clean\n', whitespace);
    cases.push(caseResult('仅未暂存问题不阻断', 'miss', staged.blocked === false, staged.detail));
    await rm(path.join(target, 'unstaged.txt'));
    // 同仓库的兄弟工作树没有该 hook：带空白问题的提交也不被阻断，证明 hook 只作用于目标工作树。
    const neighbour = await attemptCommit(sibling, 'sibling.txt', 'sibling dirty \n', whitespace);
    cases.push(caseResult('兄弟工作树互不影响', 'miss', neighbour.blocked === false, neighbour.detail));
    return cases;
  } finally {
    await precommitGate('uninstall', options, smokeGit);
  }
}

export default defineGate({
  id: 'staged-diff',
  name: 'Staged diff · 暂存差异门禁',
  purpose: '检查暂存内容中的空白错误和冲突标记，阻止问题进入本地提交。',
  timings: [{at: 'commit', effect: '拒绝本地 git commit，工作树与暂存区保持原样', records: 'git commit 的标准错误与退出码；无长期执行记录'}],
  health,
  async smoke() {
    let fixture;
    try {
      fixture = await precommitSmoke('init');
      const cases = await commitCases(fixture.root);
      return {verdict: cases.every(item => item.outcome === 'as-expected') ? 'passed' : 'failed',
        scope: '隔离的临时 Git 仓库与链接工作树；不接触真实登记或项目配置', cases,
        cleanup: '已卸载临时 hook 并删除临时仓库', checkedAt: new Date().toISOString()};
    } catch (error) {
      return {verdict: 'error', scope: '隔离的临时 Git 仓库与链接工作树', cases: [probeFailure('夹具', 'hit', error)],
        cleanup: '临时仓库由 finally 清理', checkedAt: new Date().toISOString()};
    } finally {
      if (fixture) await rm(fixture.root, {recursive: true, force: true});
    }
  },
});
