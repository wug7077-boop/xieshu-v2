import { defineQuery, proxyActivities, setHandler, sleep } from '@temporalio/workflow';

type Slice = { id: string; workspaceIdentity: string; baseSha: string; operationId: string };
type Request = { workflowId: string; repository: string; slices: Slice[]; issue?: number };
type Binding = { workspaceIdentity: string; sessionId: string; branch: string; writerEventId: number; gitDirKey: string };
type Candidate = { sha: string; reportId: string; allowedPaths?: string[] };
type Rejection = { reason: string; reportId: string };
type Dispatch = { status: 'confirmed'; binding: Binding } | { status: 'pending'; reason: string; writerEventId?: number };
type Observation = { status: 'accepted'; candidate: Candidate } |
  ({ status: 'rejected' } & Rejection) | { status: 'pending'; reason: string };
type Activities = {
  dispatchSlice(slice: Slice): Promise<Dispatch>;
  readSliceCandidate(slice: Slice, binding: Binding, previousRejectedReportIds: string[]): Promise<Observation>;
};
type SliceState = Slice & {
  phase: 'dispatching' | 'awaiting-candidate' | 'accepted';
  binding?: Binding; candidate?: Candidate; lastRejection?: Rejection; pendingReason?: string; writerEventId?: number;
};
type State = Omit<Request, 'slices'> & {phase: 'collecting-candidates' | 'ready-for-integration'; slices: SliceState[]};

const observationInterval = '4 seconds';
const status = defineQuery<State>('sliceCollectionStatus');
const activities = proxyActivities<Activities>({
  startToCloseTimeout: '2 minutes',
  retry: {maximumAttempts: 1},
});

export async function parallelSliceCollection({workflowId, repository, slices, issue}: Request): Promise<State> {
  const state: State = {workflowId, repository, phase: 'collecting-candidates',
    ...(issue !== undefined && {issue}),
    slices: slices.map(slice => ({...slice, phase: 'dispatching'}))};
  setHandler(status, () => state);

  async function collect(slice: Slice, item: SliceState) {
    while (!item.binding) {
      const result = await activities.dispatchSlice(slice).catch((): Dispatch =>
        ({status: 'pending', reason: 'dispatch-receipt-unavailable'}));
      if (result.status === 'confirmed') {
        item.binding = result.binding;
        item.phase = 'awaiting-candidate';
      } else {
        item.pendingReason = result.reason;
        item.writerEventId = result.writerEventId;
        await sleep(observationInterval);
      }
    }

    const binding = item.binding;
    delete item.pendingReason;
    delete item.writerEventId;
    const rejectedReports = new Set<string>();
    for (;;) {
      const result = await activities.readSliceCandidate(slice, binding, [...rejectedReports])
        .catch((): Observation => ({status: 'pending', reason: 'candidate-read-unavailable'}));
      if (result.status === 'accepted') {
        item.candidate = result.candidate;
        item.phase = 'accepted';
        delete item.pendingReason;
        return;
      }
      if (result.status === 'rejected' && result.reason !== 'duplicate-report') {
        rejectedReports.add(result.reportId);
        item.lastRejection = {reason: result.reason, reportId: result.reportId};
      }
      item.pendingReason = result.reason;
      await sleep(observationInterval);
    }
  }

  await Promise.all(slices.map((slice, index) => collect(slice, state.slices[index])));
  state.phase = 'ready-for-integration';
  return state;
}
