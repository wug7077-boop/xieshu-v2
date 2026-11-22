import test from 'node:test';
import assert from 'node:assert/strict';
import { projectScenario, compareScenarios } from '@xieshu-v2/experiment-trace';
import { withExperimentStatus } from '../packages/experiment-records/src/experiment-presentation.mjs';
import { projectLayerTrace } from '@xieshu-v2/experiment-trace/layers';

const scenario = 'issue-worktree-intake';
const report = { status: 'unsupported', issue: 17, repository: 'example/intake-trial', exitCode: 1, creates: 0, sessions: 0 };

test('旧 CLI 没有启动 Workflow，实际拒绝证据仍能定位两个版本的第一步差异', () => {
  const record = { scenario, history: null, issueIntake: { report, transport: [] } };
  const projected = projectScenario(record);
  assert.equal(projected.historyStatus, 'not-started');
  const { coverage, rows } = withExperimentStatus(projectLayerTrace(record));
  assert.equal(coverage, 'cli');
  assert.equal(rows[0].eventId, null);
  assert.equal(rows[0].output.createCount, 0);
  assert.equal(compareScenarios(projected, projected).status, 'same');
  const candidate = { scenario, historyStatus: 'available', stateStatus: 'available', phase: 'discovering-candidate',
    verdict: 'passed', steps: [{ stage: 'issue-intake', outcome: 'registered', eventId: '1' }] };
  const difference = compareScenarios(projected, candidate).firstDifference;
  assert.equal(difference.index, 0);
  assert.equal(candidate.steps[difference.index].eventId, '1');
  assert.equal(projected.steps[difference.index].eventId, null);
});

test('缺少实测或账本存在副作用不能报告旧 CLI 预期拒绝', () => {
  assert.throws(() => projectScenario({ scenario }), /工单登记证据缺失/);
  const observation = { report, transport: [{ action: 'create-request' }] };
  assert.throws(() => projectScenario({ scenario, issueIntake: observation }), /未创建工作树/);
  assert.equal(compareScenarios({ scenario, historyStatus: 'missing' }, {}).status, 'incomparable');
});
