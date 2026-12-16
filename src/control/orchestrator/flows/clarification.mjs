import { createHash } from 'node:crypto';
import { researchAdvice } from '@xieshu-v2/quality-runtime/tasks';
import { validateArtifactPayload, validateWaitResolution } from '../../../platform/contracts/orchestration.mjs';

function validInvestigation(output,scope) {
  if (typeof output?.summary!=='string' || Object.keys(output).some(k=>!['summary','findings'].includes(k)) || !output.summary.trim() || output.summary.length>8000 ||
      !Array.isArray(output.findings) || output.findings.length!==scope.findingIds.length) return false;
  const outstanding=new Set(scope.findingIds);
  return output.findings.every(item=>item?.status==='pending' && researchAdvice.includes(item.title) &&
    outstanding.delete(item.id) && Object.keys(item).every(key=>['id','title','status'].includes(key)));
}

function investigation(run) {
  const { topic, draftVersion, specSummary, investigationScope: scope } = run.context;
  const brief = scope.brief ?? scope.objective ?? topic;
  const scopeDigest = createHash('sha256').update(JSON.stringify([specSummary, scope])).digest('hex');
  const binding = { repository: run.repository, topic, draftVersion, scopeDigest };
  if (run.configSnapshot?.qualityTask) binding.sha = run.configSnapshot.qualityTask.headSha;
  return { brief, binding };
}

function approvedBrief(store, child) {
  const parent = child.parentRunId && store.getRun(child.parentRunId);
  if (parent?.flowType !== 'clarification' || parent.status !== 'waiting' || !parent.context.investigationScope) return;
  const [join] = store.listOpenWaits({ runId: parent.runId, kind: 'children_join' });
  if (join?.stepId !== 'join_investigation' || join.binding.childRunIds[0] !== child.runId) return;
  const approval = store.latestResolvedWait(parent.runId, 'approve_investigation');
  if (approval?.kind !== 'approval' || approval.resolution?.action !== 'approve') return;
  const { brief, binding } = investigation(parent);
  if (!validateWaitResolution({ kind: 'approval', status: 'open', binding }, approval.resolution).valid) return;
  if (Object.entries(binding).every(([key, value]) => approval.binding[key] === value)) return brief;
}

/**
 * Core Flow #3: Requirement Clarification (A Draft -> Human Approval -> Fork Read-Only B Investigation -> Closure).
 * Shares the exact same `decision_card` approval wait and `run_artifacts` board with dashboard & main session.
 */
export const clarificationFlow = {
  type: 'clarification',
  version: 1,

  initialPlan(input, configSnapshot = {}, parent) {
    if (parent?.flowType === 'clarification') {
      return {
        context: { topic: parent.context.topic, draftVersion: parent.context.draftVersion },
        steps: [{ stepId: 'run_investigation', label: '独立只读调查 (B)', stageGroup: 'clarification', kind: 'agent' }],
      };
    }
    const needsInvestigation = Boolean(input.investigationScope);
    return {
      context: {
        ...(configSnapshot.qualityTask && {title:input.title}),
        topic: input.topic ?? 'untitled',
        draftVersion: input.draftVersion ?? 1,
        specSummary: input.specSummary ?? '',
        investigationScope: input.investigationScope ?? null,
        findings: [],
      },
      artifacts: [
        {
          name: 'spec', kind: 'data',
          payload: { topic: input.topic ?? 'untitled', version: input.draftVersion ?? 1, summary: input.specSummary ?? '' },
        },
      ],
      steps: needsInvestigation
        ? [
            { stepId: 'approve_investigation', label: '审批受权调查方案', stageGroup: 'clarification', kind: 'wait', dependsOn: [] },
            { stepId: 'close_topic', label: '记录调查事实并结项', stageGroup: 'clarification', kind: 'action', dependsOn: ['join_investigation'] },
          ]
        : [
            { stepId: 'close_topic', label: '需求澄清定稿结项', stageGroup: 'clarification', kind: 'action', dependsOn: [] },
          ],
    };
  },

  async executeStep(step, run, { store, orca, withPool }, signal) {
    const ctx = run.context;

    if (step.stepId === 'approve_investigation') {
      const { brief, binding } = investigation(run);
      if (typeof ctx.topic !== 'string' || !ctx.topic.trim() || !Number.isSafeInteger(ctx.draftVersion) ||
          ctx.draftVersion < 1 || typeof brief !== 'string' || !brief.trim()) {
        return { status: 'failed', error: { code: 'invalid-investigation', message: '调查需要主题、正整数版本和简报' } };
      }
      return {
        status: 'wait',
        wait: {
          kind: 'approval',
          binding,
          card: {
            title: run.configSnapshot?.qualityTask ? '批准巡检只读调查 · '+ctx.topic : `批准需求调查：${ctx.topic}（第 ${ctx.draftVersion} 版）`,
            summary: run.configSnapshot?.qualityTask ? ctx.investigationScope.objective : [ctx.specSummary, ctx.investigationScope.objective, '只读调查简报：' + brief].filter(Boolean).join('\n'),
            binding,
            actions: [
              { id: 'approve', label: '批准派发调查', style: 'primary' },
              { id: 'reject', label: '退回修改草稿', style: 'danger' },
            ],
          },
        },
      };
    }

    if (step.stepId === 'run_investigation') {
      const brief = approvedBrief(store, run);
      if (!brief) return { status: 'failed', error: { code: 'unconfirmed-investigation', message: '调查与原审批不符，请重新提请审批' } };
      if (!orca) throw Object.assign(new Error('缺少必填编排适配器：orca'), { retryable: false, code: 'adapter-not-configured' });
      let researcher = store.listAgentSessions(run.runId).find(s => s.role === 'researcher' && !['released', 'stopped'].includes(s.status));
      if (!researcher) {
        // Read-only investigation runs lock-free!
        const spawned = await withPool('orca', () => orca.spawn({
          store, run, role: 'researcher', writable: false,
          brief,
          pendingOpKey: step.pendingOpKey ?? `investigate:${run.runId}`,
          signal,
        }));
        if (spawned.status === 'cancelled') return { status: 'wait', keepAttempt: true, retryAfterMs: 1_000 };
        researcher = spawned.session;
      }
      const obs = await withPool('orca', () => orca.observe({ store, session: researcher }));
      if (obs.state === 'working') return { status: 'wait', keepAttempt: true, retryAfterMs: 2_000 };
      if (obs.state === 'stopped' || obs.state === 'stuck') {
        const reason = obs.reason ?? 'investigation-stopped';
        return { status: 'failed', error: { message: reason }, escalateToParent: { role: 'researcher', reason } };
      }
      if (obs.state === 'done') {
        await orca.release({ store, session: researcher });
        try {
          const scope = store.getRun(run.parentRunId).configSnapshot?.qualityTask;
          if (scope && !validInvestigation(obs.output, scope)) throw new TypeError('调查未逐项给出有效的整改建议');
          const rows = obs.output?.findings;
          if (!Array.isArray(rows)) throw new TypeError('调查结果缺少 findings 数组');
          const findings = rows.map((item, i) => ({
            id: item?.id ?? `F${i + 1}`, title: item?.title ?? item?.summary, status: item?.status,
            source: 'agent', ...(item?.evidenceRefs && { evidenceRefs: item.evidenceRefs }),
          }));
          validateArtifactPayload('checklist', { items: findings });
          return { status: 'completed', output: { findings, summary: obs.output.summary ?? '' } };
        } catch (error) {
          return { status: 'failed', error: { code: 'invalid-investigation-result', message: error.message },
            escalateToParent: { role: 'researcher', reason: error.message } };
        }
      }
      return { status: 'wait', keepAttempt: true, retryAfterMs: 2_000 };
    }

    if (step.stepId === 'close_topic') {
      const output = { closed: true, topic: ctx.topic };
      if (ctx.investigationScope) {
        const wait = store.latestResolvedWait(run.runId, 'join_investigation');
        const join = store.readJoin(wait);
        if (wait?.resolvedBy !== 'kernel' || !join?.outcome.ok || join.children.length !== 1) {
          return { status: 'failed', error: { code: 'investigation-failed', message: '只读调查未完成' } };
        }
        output.findings = store.getStep(join.children[0].runId, 'run_investigation')?.output?.findings;
        if (!Array.isArray(output.findings)) return { status: 'failed', error: { code: 'invalid-investigation-result' } };
      }
      return { status: 'completed', output };
    }

    return { status: 'failed', error: { message: `未知步骤：${step.stepId}` } };
  },

  onTransition(run, _steps, _artifacts, trigger) {
    const ctx = run.context;

    if (trigger.type === 'wait.resolved' && trigger.stepId === 'approve_investigation') {
      if (trigger.wait.resolution?.action !== 'approve') {
        return { failRun: { reason: 'investigation-rejected' } };
      }
      return {
        addSteps: [{ stepId: 'join_investigation', label: '等待只读调查', stageGroup: 'clarification',
          kind: 'join', status: 'waiting', dependsOn: ['approve_investigation'] }],
        forkChildren: { stepId: 'join_investigation', children: [{
          flowType: 'clarification',
          // Only the root owns the dispatch identity. The child reads its approved scope from that root.
          ...(run.configSnapshot?.qualityTask && { configSnapshot: {} }),
        }] },
      };
    }

    if (trigger.type === 'step.completed' && trigger.stepId === 'run_investigation') {
      return { completeRun: { summary: '只读调查完成' } };
    }

    if (trigger.type === 'step.completed' && trigger.stepId === 'close_topic') {
      const completeRun = { summary: `主题 ${ctx.topic} 澄清结项` };
      if (!ctx.investigationScope) return { completeRun };
      return {
        completeRun,
        setContext: { findings: trigger.output.findings },
        recordArtifacts: [{
          name: 'investigation_findings', kind: 'checklist',
          payload: { items: trigger.output.findings },
        }],
      };
    }

    return {};
  },
};
