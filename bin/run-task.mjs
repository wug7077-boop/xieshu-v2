#!/usr/bin/env node
import { mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Connection, WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';

import { projectDigest } from '../src/domain/project.mjs';
import { readProject } from '../src/control/read-project.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const [id,receiptPath,profilePath,issueText] = process.argv.slice(2);
if (!/^[a-zA-Z0-9][\w.-]{0,99}$/.test(id ?? '') || !receiptPath || !process.env.TEMPORAL_ADDRESS) {
  throw new Error('TEMPORAL_ADDRESS=host:port npm run task -- <workflow-id> <orca-launch-receipt.json> [project.json] [issue-number]');
}
const receipt = JSON.parse(await readFile(receiptPath,'utf8'));
const {worktree:tree,launch} = receipt.result ?? {};
if (!receipt.ok || launch?.outcome?.kind !== 'structured' || launch.prompt?.outcome !== 'journaled' ||
    !tree?.identity?.key || !path.isAbsolute(tree.path) || !/^[a-f0-9]{40}$/.test(tree.head) ||
    !launch.outcome.sessionId || !tree.branch?.startsWith('refs/heads/')) {
  throw new Error('需要携带初始 HEAD、工作树和已投递结构化会话的 Orca 创建回执');
}
const pilotFile = path.resolve(here, '../profiles/pilot.json');
const project = await readProject(profilePath ?? pilotFile, {worktreePath:tree.path});
const branch = tree.branch.slice('refs/heads/'.length);
if (tree.projectId !== 'github:' + project.repository || !branch || branch === project.baseBranch ||
    !['refs/remotes/origin/', 'refs/heads/', ''].some(prefix => tree.baseRef === prefix + project.baseBranch)) {
  throw new Error('Orca 仓库或分支与操作员提供的项目清单不符');
}
if (issueText !== undefined && (!/^[1-9]\d*$/.test(issueText) || !Number.isSafeInteger(Number(issueText)))) {
  throw new Error('工单号必须是正整数');
}
const dir = path.resolve(process.env.XIESHU_STATE_DIR ?? '.xieshu/tasks',id);
await mkdir(dir, {recursive:true,mode:0o700});
const relative = path.relative(await realpath(tree.path), await realpath(dir));
if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
  throw new Error('状态和人工决定目录必须位于候选工作区之外');
}
const input = {
  workflowId:id,repository:project.repository,baseBranch:project.baseBranch,profileDigest:projectDigest(project),
  ...(issueText ? {issue:Number(issueText)} : {}),
  branch,baseSha:tree.head,workspaceIdentity:tree.identity.key,
  sessionId:launch.outcome.sessionId,
};
Object.assign(process.env,{
  XIESHU_PROJECT_SNAPSHOT:JSON.stringify(project),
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
  // Pre-profile pilot runs can only resume with the original trusted pilot configuration.
  const expected = {...input};
  if (original && !Object.hasOwn(original, 'profileDigest') &&
      projectDigest(await readProject(pilotFile, {worktreePath:tree.path})) === input.profileDigest) {
    delete expected.profileDigest;
  }
  if (start?.workflowType?.name !== 'autoSinglePr' || !original ||
      Object.keys(original).length !== Object.keys(expected).length ||
      !Object.keys(expected).every(key => original[key] === expected[key])) throw new Error('原 Workflow 的启动绑定不同');
  console.log(JSON.stringify({workflowId:id,queue,initialHead:input.baseSha,workspace:input.workspaceIdentity}));
  const stop = () => worker.shutdown();
  process.once('SIGTERM',stop); process.once('SIGINT',stop);
  const result = await worker.runUntil(handle.result(),{promiseCompletionTimeout:'5s'});
  console.log(JSON.stringify(result));
} finally {
  await connection.close(); await native.close();
}
