/**
 * Core Flow #3: Requirement Clarification (A Draft -> Human Approval -> Fork Read-Only B Investigation -> Closure).
 * Shares the exact same `decision_card` approval wait and `run_artifacts` board with dashboard & main session.
 */
export const clarificationFlow = {
  type: 'clarification',
  version: 1,

  initialPlan(input) {
    const needsInvestigation = Boolean(input.investigationScope);
    return {
      context: {
        topic: input.topic ?? 'untitled',
        draftVersion: input.draftVersion ?? 1,
        specSummary: input.specSummary ?? '',
        investigationScope: input.investigationScope ?? null,
        approved: false,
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
            { stepId: 'run_investigation', label: '独立只读调查 (B)', stageGroup: 'clarification', kind: 'agent', dependsOn: ['approve_investigation'] },
            { stepId: 'close_topic', label: '记录调查事实并结项', stageGroup: 'clarification', kind: 'action', dependsOn: ['run_investigation'] },
          ]
        : [
            { stepId: 'close_topic', label: '需求澄清定稿结项', stageGroup: 'clarification', kind: 'action', dependsOn: [] },
          ],
    };
  },

  async executeStep(step, run, { store, orca, withPool }, signal) {
    const ctx = run.context;

    if (step.stepId === 'approve_investigation') {
      return {
        status: 'wait',
        wait: {
          kind: 'approval',
          binding: { repository: run.repository, topic: ctx.topic },
          card: {
            title: `批准需求调查：${ctx.topic}`,
            summary: ctx.investigationScope?.objective ?? ctx.specSummary,
            binding: { repository: run.repository, topic: ctx.topic },
            actions: [
              { id: 'approve', label: '批准派发调查', style: 'primary' },
              { id: 'reject', label: '退回修改草稿', style: 'danger' },
            ],
          },
        },
      };
    }

    if (step.stepId === 'run_investigation') {
      if (!orca) throw Object.assign(new Error('缺少必填编排适配器：orca'), { retryable: false, code: 'adapter-not-configured' });
      let researcher = store.listAgentSessions(run.runId).find(s => s.role === 'researcher' && !['released', 'stopped'].includes(s.status));
      if (!researcher) {
        // Read-only investigation runs lock-free!
        const spawned = await withPool('orca', () => orca.spawn({
          store, run, role: 'researcher', writable: false,
          brief: ctx.investigationScope?.brief ?? ctx.investigationScope?.objective ?? ctx.topic,
          pendingOpKey: step.pendingOpKey ?? `investigate:${run.runId}`,
          signal,
        }));
        if (spawned.status === 'cancelled') return { status: 'wait', keepAttempt: true, retryAfterMs: 1_000 };
        researcher = spawned.session;
      }
      const obs = await withPool('orca', () => orca.observe({ store, session: researcher }));
      if (obs.state === 'working') return { status: 'wait', keepAttempt: true, retryAfterMs: 2_000 };
      if (obs.state === 'stopped' || obs.state === 'stuck') {
        await orca.release({ store, session: researcher });
        return { status: 'failed', error: { message: obs.reason ?? 'investigation-stopped' } };
      }
      if (obs.state === 'done') {
        await orca.release({ store, session: researcher });
        return { status: 'completed', output: { findings: obs.output?.findings ?? [], summary: obs.output?.summary ?? '' } };
      }
      return { status: 'wait', keepAttempt: true, retryAfterMs: 2_000 };
    }

    if (step.stepId === 'close_topic') {
      return { status: 'completed', output: { closed: true, topic: ctx.topic } };
    }

    return { status: 'failed', error: { message: `未知步骤：${step.stepId}` } };
  },

  onTransition(run, _steps, _artifacts, trigger) {
    const ctx = run.context;

    if (trigger.type === 'wait.resolved' && trigger.stepId === 'approve_investigation') {
      if (trigger.wait.resolution?.action === 'reject') {
        return { failRun: { reason: 'investigation-rejected' } };
      }
      return { setContext: { approved: true } };
    }

    if (trigger.type === 'step.completed' && trigger.stepId === 'run_investigation') {
      return {
        setContext: { findings: trigger.output.findings },
        recordArtifacts: [{
          name: 'investigation_findings', kind: 'checklist',
          payload: {
            items: (trigger.output.findings ?? []).map((f, i) => ({
              id: f.id ?? `F${i + 1}`,
              title: f.title ?? f.summary ?? `调查结论 ${i + 1}`,
              status: f.status ?? 'pass',
              source: 'agent',
              ...(f.evidenceRefs && { evidenceRefs: f.evidenceRefs }),
            })),
          },
        }],
      };
    }

    if (trigger.type === 'step.completed' && trigger.stepId === 'close_topic') {
      return { completeRun: { summary: `主题 ${ctx.topic} 澄清结项` } };
    }

    return {};
  },
};
