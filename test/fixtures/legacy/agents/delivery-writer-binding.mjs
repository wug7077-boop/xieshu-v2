import { readWorktreeWriter } from '../../../../src/agents/writer-claims.mjs';

async function currentBinding(worktreePath, input, expected) {
  const {resource, operation} = await readWorktreeWriter(worktreePath, input, {requireWritable: true});
  const binding = {...resource, workflowId: input.workflowId, sessionId: input.sessionId};
  if (operation && (operation.launchState !== 'confirmed' ||
      Object.entries(binding).some(([field, value]) => operation[field] !== value))) {
    throw new Error('工作树写入权与交付不符：原任务、工作树和会话必须仍由已确认的持有者绑定');
  }
  const current = {...binding, operationId: operation?.operationId ?? null, sliceId: operation?.sliceId ?? null};
  if (expected !== undefined) {
    if (!expected || Object.entries(current).some(([field, value]) => expected[field] !== value)) {
      throw new Error('交付写入权绑定已变化：需要原工作树、会话、分片和启动操作');
    }
  } else if (operation?.hasRetiredSession) {
    throw new Error('原会话已有释放记录，需要提供当前写入权的完整回执');
  }
  return current;
}

/** Capture the resource and owner before attaching a worker to its delivery queue. */
export async function bindDeliveryWriter(worktreePath, input, receipt) {
  if (receipt.role === 'read-only-acceptance') throw new Error('只读验收工作树不能绑定交付 writer');
  if (!Object.hasOwn(receipt, 'writer')) return currentBinding(worktreePath, input);
  const writer = receipt.writer;
  if (writer?.status !== 'confirmed' || !writer.holder?.operationId || !writer.holder?.sliceId) {
    throw new Error('交付回执没有已确认的工作树写入权');
  }
  return currentBinding(worktreePath, input, writer.holder);
}

/** Each send must still be authorized by the owner captured at worker start. */
export async function checkFeedbackWriter(worktreePath, input, expected) {
  const saved = process.env.XIESHU_WRITER_BINDING;
  await currentBinding(worktreePath, input, expected ?? (saved === undefined ? undefined : JSON.parse(saved)));
}
