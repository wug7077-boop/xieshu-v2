#!/usr/bin/env node
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Connection, WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';

const here = path.dirname(fileURLToPath(import.meta.url));
const [id,receiptPath] = process.argv.slice(2);
if (!/^[a-zA-Z0-9][\w.-]{0,99}$/.test(id ?? '') || !receiptPath || !process.env.TEMPORAL_ADDRESS) {
  throw new Error('TEMPORAL_ADDRESS=host:port npm run task -- <workflow-id> <orca-launch-receipt.json>');
}
const receipt = JSON.parse(await readFile(receiptPath,'utf8'));
const {worktree:tree,launch} = receipt.result ?? {};
if (!receipt.ok || launch?.outcome?.kind !== 'structured' || launch.prompt?.outcome !== 'journaled' ||
    !tree?.identity?.key || !path.isAbsolute(tree.path) || !/^[a-f0-9]{40}$/.test(tree.head) ||
    !launch.outcome.sessionId || !/^refs\/heads\/pilot\/[\w.-]+$/.test(tree.branch)) {
  throw new Error('需要携带初始 HEAD、工作树和已投递结构化会话的 Orca 创建回执');
}
const dir = path.resolve(process.env.XIESHU_STATE_DIR ?? '.xieshu/tasks',id);
await mkdir(dir, {recursive:true,mode:0o700});
const input = {
  workflowId:id,repository:'wug7077-boop/xieshu-v2-pilot',baseBranch:'main',
  branch:tree.branch.slice('refs/heads/'.length),baseSha:tree.head,workspaceIdentity:tree.identity.key,
  sessionId:launch.outcome.sessionId,
};
Object.assign(process.env,{
  PILOT_WORKFLOW_ID:id,PILOT_BRANCH:input.branch,PILOT_WORKTREE:tree.path,PILOT_WORKSPACE_ID:input.workspaceIdentity,
  PILOT_SESSION_ID:input.sessionId,PILOT_APPROVAL_FILE:path.join(dir,'approval.json'),V2_RECEIPT_DIR:path.join(dir,'feedback'),
});
const address = process.env.TEMPORAL_ADDRESS;
const queue = 'xieshu-v2-' + id;
const native = await NativeConnection.connect({address});
const connection = await Connection.connect({address});
try {
  const client = new Client({connection});
  const worker = await Worker.create({connection:native,taskQueue:queue,
    workflowsPath:path.resolve(here,'../src/engine/auto-workflow.ts'),activities:{
      ...await import('../src/github/activities.mjs'), ...await import('../src/agents/orca.mjs'),
    }});
  const handle = await client.workflow.start('autoSinglePr',{workflowId:id,taskQueue:queue,args:[input],
    workflowIdConflictPolicy:WorkflowIdConflictPolicy.USE_EXISTING,workflowIdReusePolicy:WorkflowIdReusePolicy.REJECT_DUPLICATE});
  // USE_EXISTING supports host restart. Verify the persisted input before polling
  // this task-specific queue with the current process's external credentials.
  const history = await handle.fetchHistory();
  const start = history.events[0]?.workflowExecutionStartedEventAttributes;
  const payload = start?.input?.payloads?.[0]?.data;
  const original = payload && JSON.parse(Buffer.from(payload).toString());
  if (start?.workflowType?.name !== 'autoSinglePr' || !original ||
      !Object.keys(input).every(key => original[key] === input[key])) throw new Error('原 Workflow 的启动绑定不同');
  console.log(JSON.stringify({workflowId:id,queue,initialHead:input.baseSha,workspace:input.workspaceIdentity}));
  const stop = () => worker.shutdown();
  process.once('SIGTERM',stop); process.once('SIGINT',stop);
  const result = await worker.runUntil(handle.result(),{promiseCompletionTimeout:'5s'});
  console.log(JSON.stringify(result));
} finally {
  await connection.close(); await native.close();
}
