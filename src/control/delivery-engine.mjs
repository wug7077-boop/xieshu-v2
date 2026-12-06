export const DEFAULT_DELIVERY_ENGINE = 'v2';

export function validateDeliveryEngine(value) {
  if (value === undefined || value === '') return undefined;
  if (value === 'v1') throw new Error('V1 交付引擎已退场，请移除 XIESHU_DELIVERY_ENGINE=v1，使用默认 V2（deliveryCoreV2）');
  if (value === DEFAULT_DELIVERY_ENGINE) return value;
  throw new Error(`不支持的交付引擎版本：${value}（仅支持 v2）`);
}

export function retiredDeliveryRun(workflowId, runId) {
  return new Error(`V1 交付引擎已退场，原登记 ${workflowId}${runId ? ' / ' + runId : ''} 无法续办。请沿原 Run 核对历史，由操作员为后续交付使用新工单启动默认 V2（deliveryCoreV2）`);
}

export function assertIssueDeliveryAvailable(reservation) {
  if (!reservation) return;
  const {type, engineVersion, intakeRequest, workflowId, runId} = reservation;
  // issueTaskIntake is still the SQLite type for all three Issue workflows.
  if (type === 'autoSinglePr' || type === 'issueTaskIntake' && (engineVersion === 'v1' ||
      engineVersion !== DEFAULT_DELIVERY_ENGINE && intakeRequest &&
      !intakeRequest.acceptance && !intakeRequest.coordinationOnly)) {
    throw retiredDeliveryRun(workflowId, runId);
  }
}
