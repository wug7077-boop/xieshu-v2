import { defineQuery, proxyActivities, setHandler, sleep, startChild } from '@temporalio/workflow';
import { sliceDeliveryTarget } from '../domain/slice-delivery.mjs';
import { deliveryCoreV2 } from './delivery-core-v2.js';

export { deliveryCoreV2 };

type Mode = 'split' | 'combined';
type ChildInput = Parameters<typeof deliveryCoreV2>[0] & {branch: string; baseSha: string; profileDigest: string};
type ChildResult = Awaited<ReturnType<typeof deliveryCoreV2>>;
type Delivery = {id: string; input: ChildInput; sha?: string};
type Request = { workflowId: string; sourceWorkflowId: string; sourceRunId: string; repository: string;
  mode: Mode; deliveries: Delivery[] };
type Integration = {status: 'pending'; reason: string} | {status: 'prepared'; sha: string} | {status: 'blocked'; reason: string; paths?: string[]};
type DeliveryState = {id: string; workflowId: string; sha?: string; runId?: string; result?: ChildResult; reason?: string};
type State = {workflowId: string; sourceWorkflowId: string; sourceRunId: string; repository: string; mode: Mode;
  phase: 'preparing-integration' | 'integration-blocked' | 'delivering' | 'merged' | 'needs-attention';
  deliveries: DeliveryState[]; integration?: Integration};

const current = defineQuery<State>('slicePrStatus');
const activities = proxyActivities<{prepareSliceIntegration(): Promise<Integration>}>({
  startToCloseTimeout: '3 minutes',
  retry: {maximumAttempts: 1},
});

export async function slicePrDelivery(request: Request): Promise<State> {
  const {workflowId, sourceWorkflowId, sourceRunId, repository, mode, deliveries} = request;
  const state: State = {workflowId, sourceWorkflowId, sourceRunId, repository, mode,
    phase: mode === 'combined' ? 'preparing-integration' : 'delivering',
    deliveries: deliveries.map(({id, input, sha}) => ({id, workflowId: input.workflowId, sha}))};
  setHandler(current, () => state);
  if (mode === 'combined') {
    // Retrying the same operation only observes or finishes the same local commit.
    for (;;) {
      state.integration = await activities.prepareSliceIntegration()
        .catch((): Integration => ({status: 'pending', reason: 'integration-receipt-unavailable'}));
      if (state.integration.status !== 'pending') break;
      await sleep('5 seconds');
    }
    if (state.integration.status === 'blocked') {
      state.phase = 'integration-blocked';
      return state;
    }
    state.deliveries[0].sha = state.integration.sha;
  }

  state.phase = 'delivering';
  await Promise.all(deliveries.map(async ({input}, index) => {
    const delivery = state.deliveries[index];
    try {
      const childInput = mode === 'combined'
        ? {...input, target: sliceDeliveryTarget(input, delivery.sha!)}
        : input;
      const child = await startChild(deliveryCoreV2, {
        workflowId: delivery.workflowId, args: [childInput],
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
      delivery.runId = child.firstExecutionRunId;
      delivery.result = await child.result();
    } catch {
      delivery.reason = 'child-delivery-unavailable';
    }
  }));
  state.phase = state.deliveries.every(delivery => delivery.result?.phase === 'merged') ? 'merged' : 'needs-attention';
  return state;
}
