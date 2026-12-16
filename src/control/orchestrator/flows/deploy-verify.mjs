import { envLockKey, SHA_PATTERN, validateArtifactPayload } from '../../../platform/contracts/orchestration.mjs';

function failure(code, message, details) {
  return { status: 'failed', error: { code, message, ...details } };
}

// Fields echoed by the adapter must agree with the request, including on readback.
function targetConflict(receipt, target, requiredSha) {
  const fields = { ...target, deployedSha: target.targetSha, restoredSha: target.targetSha };
  for (const [field, expected] of Object.entries(fields)) {
    const observed = receipt?.[field];
    if ((field === requiredSha || observed !== undefined) && observed !== expected) {
      return failure('deployment-target-mismatch', `部署回执的 ${field} 与请求不符`, {
        environment: target.environment, field, expected, observed: observed ?? null,
      });
    }
  }
}

async function verifyTarget(deployer, target, phase) {
  if (typeof deployer.verify !== 'function') return failure('adapter-not-configured', '部署器缺少健康验收能力');
  const res = await deployer.verify({ ...target, phase });
  const conflict = targetConflict(res, target);
  if (conflict) return conflict;
  const items = res?.items === undefined ? [] : res.items;
  const media = res?.media ?? [];
  try {
    validateArtifactPayload('checklist', { items });
    if (!Array.isArray(media)) throw new TypeError('验收媒体须为数组');
    for (const entry of media) validateArtifactPayload('media', entry);
  } catch (error) {
    return failure('invalid-verification-receipt', error.message);
  }
  if (res?.ok !== true || items.some(item => !['pass', 'waived'].includes(item.status))) {
    return failure('verification-failed', res?.reason ?? `${target.environment} 健康验收未通过`, { items });
  }
  const output = { environment: target.environment, items, media };
  if (phase === 'rollback') output.restoredSha = target.targetSha;
  return { status: 'completed', output };
}

async function changeDeployment(step, run, target, action, { store, deployer }, signal) {
  const { repository, environment, targetSha, runId } = target;
  const rollback = action === 'rollback';
  signal?.throwIfAborted();
  const resourceKey = envLockKey(repository, environment);
  const lock = store.acquireLock(resourceKey, runId, { meta: { environment, targetSha, rollback } });
  if (!lock.acquired) return { status: 'lock-wait', resourceKey, holder: lock.holder };

  const opKey = `${step.stepId}:${runId}:${environment}:${targetSha}`;
  const request = { ...target, opKey, action };
  const ctx = run.context;
  let receipt;
  if (step.pendingOpKey) {
    if (step.pendingOpKey !== opKey) return failure('deployment-operation-mismatch', '待核对的操作与本次发布不符');
    if (rollback && step.pendingOpMeta?.restoredSha === targetSha) {
      return verifyTarget(deployer, target, 'rollback');
    }
    if (typeof deployer.readOperation !== 'function') return failure('deployment-receipt-unknown', '缺少按原操作键回读部署回执的能力', { opKey });
    receipt = await deployer.readOperation(request);
  } else {
    // An existing deploy lock retains its metadata. A newly acquired rollback
    // lock needs an ownership check before the first write, never after it.
    if (rollback && lock.lock.meta.rollback) {
      const current = await deployer.readDeployment?.({ repository, environment });
      const owner = { ...target, targetSha: ctx.targetSha };
      if (current?.runId !== runId || targetConflict(current, owner, 'deployedSha')) {
        return failure('rollback-ownership-conflict', '无法确认环境仍属于本次发布，已停止回滚', {
          environment, expectedSha: ctx.targetSha, observedSha: current?.deployedSha ?? null,
          observedRunId: current?.runId ?? null, observedEnvironment: current?.environment ?? null,
        });
      }
    }
    signal?.throwIfAborted();
    store.upsertStep({ ...step, pendingOpKey: opKey });
    receipt = rollback
      ? await deployer.rollback({ ...request, failedSha: ctx.targetSha, expectedRunId: runId })
      : await deployer.deploy({ ...request, previousSha: ctx.previousSha });
  }

  const pending = receipt == null || receipt.status === 'pending';
  if (step.pendingOpKey && !pending && receipt.opKey !== opKey) {
    return failure('deployment-operation-mismatch', '回读结果缺少匹配的操作键', { opKey });
  }
  const requiredSha = rollback ? 'restoredSha' : 'deployedSha';
  const conflict = targetConflict(receipt, request, !pending && receipt.ok === true ? requiredSha : null);
  if (conflict) return conflict;
  if (pending) return { status: 'retry', error: { code: 'deployment-receipt-pending', message: '等待原操作回执', opKey } };
  if (receipt.ok !== true) {
    return failure('invalid-deployment-receipt', receipt.reason ?? '缺少目标版本的成功回执', { environment, targetSha, opKey });
  }
  if (!rollback) return { status: 'completed', output: { environment, deployedSha: receipt.deployedSha, url: receipt.url ?? null } };

  // A health probe may time out after a confirmed restore. Retry only the probe.
  signal?.throwIfAborted();
  store.upsertStep({ ...step, pendingOpKey: opKey, pendingOpMeta: { restoredSha: receipt.restoredSha } });
  return verifyTarget(deployer, target, 'rollback');
}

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

  async executeStep(step, run, { store, deployer, withPool }, signal) {
    const ctx = run.context;
    if (step.stepId !== 'approve_prod' && !deployer) {
      throw Object.assign(new Error('缺少必填编排适配器：deployer'), {
        retryable: false,
        code: 'adapter-not-configured',
      });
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
      // A resumed run may have a decision recorded before environment binding was enforced.
      const approval = store.latestResolvedWait(run.runId, 'approve_prod');
      if (approval?.resolution?.action !== 'approve' || approval.resolution.environment !== ctx.prodEnv ||
          approval.binding.environment !== ctx.prodEnv || approval.binding.repository !== run.repository ||
          approval.binding.sha !== ctx.targetSha) {
        return { status: 'failed', error: { code: 'invalid-production-approval', message: '缺少与本次生产发布匹配的批准' } };
      }
    }

    const match = /^(deploy|verify|rollback)_(staging|prod)$/.exec(step.stepId);
    if (!match) return failure('unknown-deployment-step', `未知部署步骤：${step.stepId}`);
    const [, action, stage] = match;
    const environment = stage === 'prod' ? ctx.prodEnv : ctx.stagingEnv;
    const targetSha = action === 'rollback' ? ctx.previousSha : ctx.targetSha;
    if (typeof targetSha !== 'string' || !SHA_PATTERN.test(targetSha)) return failure('invalid-deployment-sha', '发布目标须为完整 SHA');
    const target = { repository: run.repository, environment, targetSha, runId: run.runId };
    if (action === 'verify') {
      // Completed steps from older versions may contain a different deployed SHA.
      const deployed = store.getStep(run.runId, `deploy_${stage}`).output;
      const conflict = targetConflict(deployed, target, 'deployedSha');
      if (conflict) return conflict;
      return withPool('deploy', () => verifyTarget(deployer, target, 'deploy'));
    }
    return withPool('deploy', () => changeDeployment(step, run, target, action, { store, deployer }, signal));
  },

  onTransition(run, steps, _artifacts, trigger) {
    const ctx = run.context;
    const stagingLock = envLockKey(run.repository, ctx.stagingEnv);
    const prodLock = ctx.prodEnv ? envLockKey(run.repository, ctx.prodEnv) : null;

    if (trigger.type === 'step.failed') {
      const { stepId, error } = trigger;
      // Only compensate a confirmed deployment. An unknown or conflicting
      // write receipt does not establish ownership of the target environment.
      if (['verify_staging', 'verify_prod'].includes(stepId) && ctx.previousSha && error?.code !== 'deployment-target-mismatch') {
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
        }, {
          name: `verify_rollback_${output.environment}`, kind: 'checklist', payload: { items: output.items },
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
