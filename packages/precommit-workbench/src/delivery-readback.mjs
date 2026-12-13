const workflow = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const run = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function frozenScope(records, row) {
  if (row.slicePathScope !== 'frozen' || !workflow.test(row.sourceWorkflowId) ||
      !run.test(row.sourceRunId) || !Array.isArray(row.sourceSlices) || !row.sourceSlices.length) return;
  let source;
  try {
    source = await records.read(row.sourceWorkflowId, row.sourceRunId);
  } catch (error) {
    if ([404, 503].includes(error.status)) return;
    throw error;
  }
  if (source.repository !== row.repository || source.workflowId !== row.sourceWorkflowId ||
      source.runId !== row.sourceRunId || !source.sliceCollection) return;
  const scope = row.sourceSlices.map(slice => source.slices?.find(item =>
    item.id === slice.id && item.candidateSha === slice.sha && item.candidateEventId && item.allowedPaths?.length));
  if (scope.every(Boolean)) return scope.map(({id, allowedPaths, candidateEventId}) => ({id, allowedPaths, candidateEventId}));
}

export function deliveryReadback(getRecords, badRequest) {
  async function read(action) {
    const records = getRecords();
    if (!records) return {status: 'unavailable', reason: '当前宿主未装配真实交付记录服务'};
    try {
      const data = await action(records);
      if (getRecords() === records) return data;
      return {status: 'unavailable', reason: '真实交付记录服务已卸载，请刷新'};
    } catch (error) {
      return error.status === 404
        ? {status: 'missing', reason: '未找到该任务及 Run 的执行证据'}
        : {status: 'unavailable', reason: error.status === 503 ? 'Temporal 暂不可用或读取超时' : '无法读取或校验真实交付证据'};
    }
  }

  return {
    list: repository => read(async records => {
      const {deliveries, liveStatus} = await records.listWithStatus();
      const runs = deliveries.filter(row => row.repository === repository && workflow.test(row.workflowId))
        .flatMap(row => (row.runs ?? [row]).filter(item => run.test(item.runId) &&
          !item.registration && !item.slicePrDelivery && !item.sliceCollection)
          .map(item => ({workflowId: row.workflowId, runId: item.runId, issue: row.issue})));
      if (liveStatus.status === 'offline') {
        return {status: 'unavailable', reason: liveStatus.message, runs};
      }
      return {status: runs.length ? 'available' : 'missing', runs,
        ...(liveStatus.status === 'disabled' && {reason: '当前仅能读取签收归档，Temporal 未配置'})};
    }),
    run(repository, workflowId, runId) {
      if (!workflow.test(workflowId) || !run.test(runId)) badRequest('请选择确切的交付任务和 Run');
      return read(async records => {
        const row = await records.read(workflowId, runId);
        if (row.repository !== repository || row.workflowId !== workflowId || row.runId !== runId ||
            !['index', 'history', 'live'].includes(row.evidenceSource) || !row.gateEvidence) {
          return {status: 'missing', reason: '该 Run 缺少属于此项目的交付候选证据'};
        }
        const {issue, evidenceSource, gateEvidence, candidateSha, pr, requiredJob, slicePrChild, mode,
          sourceWorkflowId, sourceRunId, sourceSlices, slicePathScope, workflowType} = row;
        const frozenPaths = slicePrChild ? await frozenScope(records, row) : undefined;
        // 当前阶段与执行状态：在线历史只采信已核验的 row.phase，绝不从未核验事件回退；签收记录取最后一个带阶段的事件。
        const phase = evidenceSource === 'live'
          ? (row.phase ?? null)
          : (row.phase ?? row.events?.findLast(event => event.phase)?.phase ?? null);
        return {status: 'available', workflowId, runId, issue, evidenceSource, gateEvidence, candidateSha, pr, requiredJob,
          phase, executionStatus: row.status ?? null,
          ...(workflowType && {workflowType}),
          // 沿用真实交付公共投影的边界：只给出分支与工作树指纹，由页面和所选项目的工作树比对。
          ...(row.binding && {binding: {branch: row.binding.branch, workspaceFingerprint: row.binding.workspaceFingerprint}}),
          ...(slicePrChild && {slicePrChild, mode, sourceWorkflowId, sourceRunId, sourceSlices, slicePathScope, frozenPaths})};
      });
    },
  };
}
