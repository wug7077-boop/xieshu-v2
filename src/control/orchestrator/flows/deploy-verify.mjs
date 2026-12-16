import { envLockKey } from '../../../platform/contracts/orchestration.mjs';

/**
 * Extension Flow #4: Automated Deployment & Target-Environment Verification.
 * Demonstrates zero-kernel-change extensibility:
 * - Exclusive `env:<repo>:<stage>` resource_locks queue concurrent deploys cleanly.
 * - Independent 3-stage evidence artifacts: merge -> deploy -> verify (`checklist` + `media`/`log`).
 * - Built-in Saga `compensate` rollback to `previousSha` on verification failure or human rejection.
 */
export const deployVerifyFlow = {
  type: 'deploy-verify',
  version: 1,

  initialPlan(input) {
    const stagingEnv = input.stagingEnv ?? 'staging';
    const prodEnv = input.prodEnv ?? null;
    const steps = [
      {
        stepId: 'deploy_staging', label: `部署至 ${stagingEnv}`, stageGroup: 'deploy',
        kind: 'action', dependsOn: [], compensateStep: 'rollback_staging',
      },
      {
        stepId: 'verify_staging', label: `${stagingEnv} 自动与 Agent 验收`, stageGroup: 'verify',
        kind: 'action', dependsOn: ['deploy_staging'],
      },
    ];
    if (prodEnv) {
      steps.push(
        {
          stepId: 'approve_prod', label: `生产发布审批 (${prodEnv})`, stageGroup: 'approval',
          kind: 'wait', dependsOn: ['verify_staging'],
        },
        {
          stepId: 'deploy_prod', label: `部署至 ${prodEnv}`, stageGroup: 'deploy',
          kind: 'action', dependsOn: ['approve_prod'], compensateStep: 'rollback_prod',
        },
        {
          stepId: 'verify_prod', label: `${prodEnv} 健康观察与验收`, stageGroup: 'verify',
          kind: 'action', dependsOn: ['deploy_prod'],
        },
      );
    }
    return {
      context: {
        targetSha: input.targetSha,
        previousSha: input.previousSha ?? null,
        pr: input.pr ?? null,
        stagingEnv,
        prodEnv,
        rollbackReason: null,
      },
      artifacts: [
        ...(input.mergeReceipt ? [{ name: 'merge_receipt', kind: 'data', payload: input.mergeReceipt }] : []),
      ],
      steps,
    };
  },

  async executeStep(step, run, { store, deployer, withPool }) {
    const ctx = run.context;
    const stagingLock = envLockKey(run.repository, ctx.stagingEnv);
    const prodLock = ctx.prodEnv ? envLockKey(run.repository, ctx.prodEnv) : null;
    if (step.stepId !== 'approve_prod' && !deployer) {
      throw Object.assign(new Error('缺少必填编排适配器：deployer'), {
        retryable: false,
        code: 'adapter-not-configured',
      });
    }

    if (step.stepId === 'deploy_staging') {
      const lock = store.acquireLock(stagingLock, run.runId, { meta: { environment: ctx.stagingEnv, targetSha: ctx.targetSha } });
      if (!lock.acquired) return { status: 'lock-wait', resourceKey: stagingLock, holder: lock.holder };
      const res = await withPool('deploy', () => deployer.deploy({
        repository: run.repository, environment: ctx.stagingEnv, targetSha: ctx.targetSha, previousSha: ctx.previousSha,
      }));
      if (!res.ok) return { status: 'failed', error: { message: res.reason ?? 'staging-deploy-failed' } };
      return { status: 'completed', output: { environment: ctx.stagingEnv, deployedSha: res.deployedSha ?? ctx.targetSha, url: res.url ?? null } };
    }

    if (step.stepId === 'verify_staging') {
      const res = await withPool('deploy', () => deployer.verify({
        repository: run.repository, environment: ctx.stagingEnv, targetSha: ctx.targetSha,
      }));
      if (!res.ok) {
        return {
          status: 'failed',
          error: { message: res.reason ?? 'staging-verify-failed', items: res.items ?? [] },
        };
      }
      return { status: 'completed', output: { environment: ctx.stagingEnv, items: res.items ?? [], media: res.media ?? [] } };
    }

    if (step.stepId === 'approve_prod') {
      return {
        status: 'wait',
        wait: {
          kind: 'approval',
          binding: { repository: run.repository, sha: ctx.targetSha, environment: ctx.prodEnv },
          card: {
            title: `生产发布审批：${ctx.prodEnv} (${ctx.targetSha.slice(0, 10)})`,
            summary: `${ctx.stagingEnv} 验收全部通过，是否批准发布生产？`,
            binding: { repository: run.repository, sha: ctx.targetSha, environment: ctx.prodEnv },
            actions: [
              { id: 'approve', label: '批准发布生产', style: 'primary' },
              { id: 'reject', label: '拒绝并回滚预发', style: 'danger' },
            ],
          },
        },
      };
    }

    if (step.stepId === 'deploy_prod') {
      const lock = store.acquireLock(prodLock, run.runId, { meta: { environment: ctx.prodEnv, targetSha: ctx.targetSha } });
      if (!lock.acquired) return { status: 'lock-wait', resourceKey: prodLock, holder: lock.holder };
      const res = await withPool('deploy', () => deployer.deploy({
        repository: run.repository, environment: ctx.prodEnv, targetSha: ctx.targetSha, previousSha: ctx.previousSha,
      }));
      if (!res.ok) return { status: 'failed', error: { message: res.reason ?? 'prod-deploy-failed' } };
      return { status: 'completed', output: { environment: ctx.prodEnv, deployedSha: res.deployedSha ?? ctx.targetSha, url: res.url ?? null } };
    }

    if (step.stepId === 'verify_prod') {
      const res = await withPool('deploy', () => deployer.verify({
        repository: run.repository, environment: ctx.prodEnv, targetSha: ctx.targetSha,
      }));
      if (!res.ok) return { status: 'failed', error: { message: res.reason ?? 'prod-verify-failed', items: res.items ?? [] } };
      return { status: 'completed', output: { environment: ctx.prodEnv, items: res.items ?? [] } };
    }

    if (step.stepId === 'rollback_staging' || step.stepId === 'rollback_prod') {
      const envName = step.stepId === 'rollback_prod' ? ctx.prodEnv : ctx.stagingEnv;
      const rollbackLock = envLockKey(run.repository, envName);
      const lock = store.acquireLock(rollbackLock, run.runId, { meta: { environment: envName, rollback: true, targetSha: ctx.previousSha } });
      if (!lock.acquired) return { status: 'lock-wait', resourceKey: rollbackLock, holder: lock.holder };
      const res = await withPool('deploy', () => deployer.rollback({
        repository: run.repository, environment: envName, targetSha: ctx.previousSha, failedSha: ctx.targetSha,
      }));
      if (!res.ok) return { status: 'failed', error: { message: res.reason ?? `rollback-${envName}-failed` } };
      return { status: 'completed', output: { environment: envName, restoredSha: ctx.previousSha } };
    }

    return { status: 'failed', error: { message: `未知部署步骤：${step.stepId}` } };
  },

  onTransition(run, steps, _artifacts, trigger) {
    const ctx = run.context;
    const stagingLock = envLockKey(run.repository, ctx.stagingEnv);
    const prodLock = ctx.prodEnv ? envLockKey(run.repository, ctx.prodEnv) : null;

    if (trigger.type === 'step.failed') {
      const { stepId, error } = trigger;
      if (['deploy_staging', 'verify_staging', 'deploy_prod', 'verify_prod'].includes(stepId) && ctx.previousSha) {
        return {
          setContext: { rollbackReason: error?.message ?? stepId },
          triggerCompensate: { failedStepId: stepId },
        };
      }
      return { failRun: error ?? { message: `${stepId}-failed` } };
    }

    if (trigger.type === 'wait.resolved' && trigger.stepId === 'approve_prod') {
      if (trigger.wait.resolution?.action === 'reject') {
        if (ctx.previousSha) {
          return {
            setContext: { rollbackReason: 'prod-approval-rejected' },
            triggerCompensate: { failedStepId: 'deploy_staging' },
          };
        }
        return { failRun: { reason: 'prod-approval-rejected' } };
      }
      return {};
    }

    if (trigger.type === 'step.completed') {
      const { stepId, output } = trigger;
      if (stepId === 'deploy_staging' || stepId === 'deploy_prod') {
        return {
          recordArtifacts: [{
            name: `deploy_${output.environment}`, kind: 'deploy',
            payload: {
              environment: output.environment, targetSha: output.deployedSha,
              previousSha: ctx.previousSha, status: 'deployed',
              healthUrl: output.url, rollbackAvailable: Boolean(ctx.previousSha),
            },
          }],
        };
      }
      if (stepId === 'verify_staging') {
        const artifacts = [
          { name: `verify_${ctx.stagingEnv}`, kind: 'checklist', payload: { items: output.items } },
          ...(output.media ?? []).map((m, i) => ({ name: `media_${ctx.stagingEnv}_${i + 1}`, kind: 'media', payload: m })),
        ];
        if (!ctx.prodEnv) {
          return {
            recordArtifacts: artifacts,
            releaseLocks: [stagingLock],
            completeRun: { summary: `${ctx.stagingEnv} 部署与验收全部通过` },
          };
        }
        return { recordArtifacts: artifacts, releaseLocks: [stagingLock] };
      }
      if (stepId === 'verify_prod') {
        return {
          recordArtifacts: [{ name: `verify_${ctx.prodEnv}`, kind: 'checklist', payload: { items: output.items } }],
          releaseLocks: [prodLock],
          completeRun: { summary: `${ctx.prodEnv} 部署与健康验收全部通过` },
        };
      }
      if (stepId === 'rollback_staging' || stepId === 'rollback_prod') {
        const pendingCompensates = steps.filter(s => s.kind === 'compensate' && s.status === 'pending');
        const releaseLocks = [stepId === 'rollback_prod' ? prodLock : stagingLock].filter(Boolean);
        const artifacts = [{
          name: `rollback_${output.environment}`, kind: 'deploy',
          payload: {
            environment: output.environment, targetSha: output.restoredSha,
            previousSha: ctx.targetSha, status: 'rolled-back', rollbackAvailable: false,
          },
        }];
        if (pendingCompensates.length === 0) {
          return {
            recordArtifacts: artifacts,
            releaseLocks,
            failRun: { reason: ctx.rollbackReason ?? 'rolled-back', rolledBack: true },
          };
        }
        return { recordArtifacts: artifacts, releaseLocks };
      }
    }

    return {};
  },
};
