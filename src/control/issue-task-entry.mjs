import path from 'node:path';
import { issueTaskId, taskApprovalFile } from '../domain/issue-task.mjs';

export function projectTemporalAddress(store, repository, value) {
  function project() {
    const row = store.get(repository);
    if (!row || row.state === 'removed') throw new Error('项目未登记或已退出协枢');
    return row;
  }
  if (value === undefined) return project().temporalAddress ?? null;

  const port = /^(?:[a-z\d._-]+|\[[a-f\d:.]+\]):([1-9]\d{0,4})$/i.exec(value)?.[1];
  if (value !== 'off' && (!port || Number(port) > 65535)) {
    throw new Error('Temporal 地址须为主机:端口，例如 127.0.0.1:7233');
  }
  return store.transaction(() => {
    const {temporalAddress: previous, ...row} = project();
    const address = value === 'off' ? null : value;
    if ((previous ?? null) !== address) store.put(address ? {...row, temporalAddress: address} : row);
    return address;
  });
}

export function issueTaskLocation(store, repository, issue) {
  const workflowId = issueTaskId(repository, issue);
  const intakeId = workflowId + '-intake';
  const reservation = store.operation(repository, intakeId);
  if (reservation && (reservation.type !== 'issueTaskIntake' || reservation.workflowId !== intakeId ||
      (reservation.repository && reservation.repository.toLowerCase() !== repository.toLowerCase()))) {
    throw new Error('工单登记与当前仓库或任务不符');
  }
  const request = reservation?.intakeRequest;
  const approvalFile = request?.workflowId === workflowId && request.issue === issue &&
    path.isAbsolute(request.stateRoot ?? '') && !request.acceptance && !request.coordinationOnly
    ? taskApprovalFile(request.stateRoot, workflowId) : null;
  return {reservation, approvalFile};
}
