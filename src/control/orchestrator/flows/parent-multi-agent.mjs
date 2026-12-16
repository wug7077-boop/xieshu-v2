/**
 * Core Flow #2: Parent Coordination & Multi-Agent Parallel Collaboration.
 * Replaces the separate 659-line issue-continuation engine AND natively supports
 * dynamic Fork/Join (`all` | `any` | `settle_all`), shared Artifact board handoff,
 * child Escalation, and cascade cancellation.
 */
export const parentMultiAgentFlow = {
  type: 'parent-multi-agent',
  version: 1,

  initialPlan(input) {
    const hasStaticChildren = Array.isArray(input.children) && input.children.length > 0;
    return {
      context: {
        title: input.title ?? '多 Agent 并行协作任务',
        policy: input.policy ?? 'all',
        failFast: input.failFast ?? true,
        childrenSpecs: input.children ?? [],
        leadBrief: input.leadBrief ?? null,
      },
      steps: [
        ...(hasStaticChildren
          ? []
          : [{ stepId: 'plan', label: 'Lead Agent 拆解并行子任务', stageGroup: 'plan', kind: 'agent', dependsOn: [] }]),
        {
          stepId: 'fork_children',
          label: '并行派发子任务',
          stageGroup: 'parallel',
          kind: 'fork',
          dependsOn: hasStaticChildren ? [] : ['plan'],
        },
        {
          stepId: 'aggregate',
          label: '汇聚子产物并收口',
          stageGroup: 'verify',
          kind: 'action',
          dependsOn: ['fork_children'],
        },
      ],
    };
  },

  async executeStep(step, run, { store, orca, withPool }, signal) {
    const ctx = run.context;

    if (step.stepId === 'plan') {
      if (!orca) throw Object.assign(new Error('缺少必填编排适配器：orca'), { retryable: false, code: 'adapter-not-configured' });
      let lead = store.listAgentSessions(run.runId).find(s => s.role === 'lead' && !['released', 'stopped'].includes(s.status));
      if (!lead) {
        const spawned = await withPool('orca', () => orca.spawn({
          store, run, role: 'lead', writable: false, brief: ctx.leadBrief ?? ctx.title,
          pendingOpKey: step.pendingOpKey ?? `lead:${run.runId}`,
          signal,
        }));
        if (spawned.status === 'cancelled') return { status: 'wait', keepAttempt: true, retryAfterMs: 1_000 };
        lead = spawned.session;
      }
      const obs = await withPool('orca', () => orca.observe({ store, session: lead }));
      if (obs.state === 'working') return { status: 'wait', keepAttempt: true, retryAfterMs: 2_000 };
      if (obs.state === 'stuck' || obs.state === 'stopped') {
        const reason = obs.reason ?? 'lead-stopped';
        return { status: 'failed', error: { message: reason }, escalateToParent: { role: 'lead', reason } };
      }
      if (obs.state === 'done') {
        await orca.release({ store, session: lead });
        return { status: 'completed', output: { children: obs.output?.children ?? [], summary: obs.output?.summary ?? '' } };
      }
      return { status: 'wait', keepAttempt: true, retryAfterMs: 2_000 };
    }

    if (step.stepId === 'fork_children') {
      // Forking is triggered atomically via onTransition directive so children_join Wait is created in lockstep.
      return { status: 'completed', output: { readyToFork: true } };
    }

    if (step.stepId === 'aggregate') {
      const wait = store.latestResolvedWait(run.runId, 'join_children');
      const join = store.readJoin(wait)?.outcome;
      if (wait?.resolvedBy !== 'kernel' || !join?.settled) {
        return { status: 'failed', error: { code: 'unconfirmed-join', message: '缺少内核核实的子任务汇聚结果' } };
      }
      const allArtifacts = store.listArtifacts(run.rootRunId);
      const items = [
        ...(join.summary?.completedIds ?? []).map(id => ({ id, title: `子任务 ${id.slice(0, 8)}`, status: 'pass', source: 'agent' })),
        ...(join.summary?.failedIds ?? []).map(id => ({ id, title: `子任务 ${id.slice(0, 8)}`, status: 'fail', source: 'agent' })),
      ];
      return {
        status: 'completed',
        output: {
          join,
          artifactCount: allArtifacts.length,
          checklist: { items },
        },
      };
    }

    return { status: 'failed', error: { message: `未知步骤：${step.stepId}` } };
  },

  onTransition(run, _steps, _artifacts, trigger) {
    const ctx = run.context;

    if (trigger.type === 'step.completed' && trigger.stepId === 'plan') {
      return {
        setContext: { childrenSpecs: trigger.output.children },
        recordArtifacts: [{ name: 'plan', kind: 'data', payload: { children: trigger.output.children, summary: trigger.output.summary } }],
      };
    }

    if (trigger.type === 'step.completed' && trigger.stepId === 'fork_children') {
      return {
        addSteps: [
          { stepId: 'join_children', label: '等待子任务汇聚', stageGroup: 'parallel', kind: 'join', dependsOn: ['fork_children'], status: 'waiting' },
          { stepId: 'aggregate', label: '汇聚子产物并收口', stageGroup: 'verify', kind: 'action', dependsOn: ['join_children'], status: 'pending' },
        ],
        forkChildren: {
          stepId: 'join_children',
          children: ctx.childrenSpecs,
          policy: ctx.policy,
          failFast: ctx.failFast,
        },
      };
    }

    if (trigger.type === 'step.completed' && trigger.stepId === 'aggregate') {
      const artifacts = [{ name: 'multi_agent_summary', kind: 'checklist', payload: trigger.output.checklist }];
      if (!trigger.output.join.ok) {
        return {
          recordArtifacts: artifacts,
          failRun: { reason: 'multi-agent-children-failed', joinResult: trigger.output.join },
        };
      }
      return {
        recordArtifacts: artifacts,
        setContext: { joinResult: trigger.output.join },
        completeRun: { summary: `并行协作完成（${trigger.output.checklist.items.length} 个子任务）` },
      };
    }

    return {};
  },
};
