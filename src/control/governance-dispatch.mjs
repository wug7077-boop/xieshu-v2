import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { check } from '../agents/native-orca.mjs';
import { bindWorktreeScope } from '../domain/path-policy.mjs';
import { isValidPath, projectDigest } from '../domain/project.mjs';
import { isProjectGitHooksEnabled, readExecutionConfig } from './config-read.mjs';
import { readDocumentGovernance } from './document-governance.mjs';
import { governanceActivities } from './governance-activities.mjs';
import { admitProjectTask } from './project-admission.mjs';
import { requireCurrentPathScopeHooks } from './project-git-hooks.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const type = 'documentGovernance';
export const governanceTaskQueue = filename => 'xieshu-governance-' + hash([hostname(),filename]).slice(0,24);
const operationId = (project,planId,filename) =>
  'governance-' + hash([project.repositoryId,project.onboardPlan,planId,governanceTaskQueue(filename)]);
const runtime = () => ({address:process.env.TEMPORAL_ADDRESS});

export function governanceTask(project, planning, id) {
  const {report,scriptPatch,scriptPaths} = planning;
  const allowedPaths = report.dispatchPaths;
  check(allowedPaths.length>0 && (report.changes.length>0 || report.checks.length>0),'这个计划没有需要派发的文档改动。');
  check(allowedPaths.every(path=>isValidPath(path) && !/[\x00-\x1f\x7f]/.test(path)),
    '计划包含不支持自动派发的路径，请用独立工作树人工处理。');
  check(Buffer.byteLength(scriptPatch)<750_000,'治理计划过大，请按目录拆分后再派发。');

  const prompt = [
    '协枢文档治理任务 '+id+'。基线 '+report.baseSha+'，计划 '+report.id+'。',
    '先读当前工作树的 AGENTS.md 和 docs/document-governance.md。已有安全的脚本改动已暂存，请保留并复核。',
    '以本次简报附带的协枢 docs/document-governance.md 共用段为准，将完整共用段同步到接入项目的 docs/document-governance.md。',
    '盘点项目已有资料，在共用段外保留项目细则，写明本项目的实际主落点、维护时机和证据入口。核对迁移分类、引用与历史证据。',
    report.sharedRules,
    '处理下面列出的治理冲突及引用，计划路径 '+JSON.stringify(allowedPaths)+'。',
    '更新引用确需改动计划外的文档时可以修改，计划外改动会连同差异记录给维护者审阅。',
    '缺少落点的旧文档归入 docs/other/，按协枢工单与文档治理约定核对并保留项目已有的工单说明，不强行删改维护者自留文案。',
    '核对内容和相对链接，把本次治理改动提交到当前本地分支。不要推送、创建 PR、修改 GitHub 或开发文件。',
    '冲突清单 '+JSON.stringify(report.checks.map(({path,from,detail})=>({path,from,detail}))),
    '核对暂存和最终变更路径。确认无未提交改动后，在最终答复末行输出 XIESHU_CANDIDATE '+id+' <完整SHA>。',
  ].join('\n');
  return {id,planId:report.id,baseSha:report.baseSha,repository:report.repository,baseBranch:report.baseBranch,
    repositoryId:project.repositoryId,profileDigest:projectDigest(project.profile),branch:'xieshu/'+id,
    scriptPatch,scriptPaths,allowedPaths,prompt,sharedRules:report.sharedRules};
}

async function usingClient(fn,address) {
  const connection = await Connection.connect({address,connectTimeout:'5s'});
  try { return await fn(new Client({connection}),connection); }
  finally { await connection.close(); }
}

async function find(client,id) {
  const handle = client.workflow.getHandle(id);
  try {return {handle,info:await handle.describe()};}
  catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

function dispatchState(row, extra={}) {
  return {workflowId: row.workflowId, repository: row.repository, planId: row.planId, baseSha: row.baseSha,
    phase:'registered', running:true, events:[{phase:'registered',at:row.requestedAt}], ...extra};
}

async function readExecutionState(client,connection,row,{info}) {
  const running = info.status.name==='RUNNING';
  const bound = client.workflow.getHandle(row.workflowId,info.runId);
  let state;
  if (running) {
    state = await connection.withDeadline(Date.now()+1800,()=>bound.query('governanceStatus')).catch(()=>null);
  } else if (info.status.name==='COMPLETED') {
    state = await bound.result();
  } else {
    state = {phase:'needs-review',events:[{phase:'needs-review',at:info.closeTime?.toISOString() ?? row.requestedAt,
      detail:'原派发已停止，请核对 Temporal 回执。'}]};
  }
  return dispatchState(row,{...state,runId:info.runId,running});
}

function readEntry(filename,repository,planId) {
  const store = openProjectStore(filename,{readOnly:true});
  try {
    const project = store.get(repository);
    check(project,'项目尚未登记。');
    const row = planId ? store.operation(repository,operationId(project,planId,filename)) :
      store.operations(repository).filter(item=>item.type===type && item.onboardPlan===project.onboardPlan)
        .sort((a,b)=>b.requestedAt.localeCompare(a.requestedAt))[0];
    return {project,row};
  } finally {store.close();}
}

export async function startGovernanceDispatch(repository,planId,baseSha,{filename,read=readDocumentGovernance,address=runtime().address,run}={}) {
  filename ??= await projectStorePath();
  const {project,row} = readEntry(filename,repository,planId);
  if (row) check(row.baseSha===baseSha && row.address===address,'原计划与本次基线或 Temporal 地址不同。');
  const id = operationId(project,planId,filename);
  return usingClient(async (client,connection)=>{
    const previous = row && await find(client,id);
    if (previous) return readExecutionState(client,connection,row,previous);

    const planning = await read(project);
    check(planning.report.id===planId && planning.report.baseSha===baseSha,'迁移计划或目标分支已变化，请重新检查文档。');
    const task = governanceTask(project,planning,id);
    const requestedAt = row?.requestedAt ?? new Date().toISOString();
    const record = {id,workflowId:id,type,planId,baseSha,requestedAt,repository:project.profile.repository};
    const managed = await admitProjectTask(project.profile, record,
      {filename,onboardPlan:project.onboardPlan,address});
    if (managed?.pathFloor) {
      task.pathFloor = managed.pathFloor;
      const pin = bindWorktreeScope(task.repository, task.id, undefined, task.pathFloor);
      await requireCurrentPathScopeHooks(task.repository, pin, {run, installationRequested: () =>
        readExecutionConfig(filename, store => isProjectGitHooksEnabled(store, task.repository, 'single-pr-default'))});
    }
    if (managed?.agentProfile) task.agentProfile = managed.agentProfile;
    try {
      const started = await client.workflow.start(type,{workflowId:id,taskQueue:governanceTaskQueue(filename),
        workflowIdReusePolicy:'REJECT_DUPLICATE',args:[task]});
      return dispatchState(record,{runId:started.firstExecutionRunId});
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      const existing = await find(client,id);
      if (!existing) throw error;
      return readExecutionState(client,connection,record,existing);
    }
  },address);
}

export async function readGovernanceDispatch(repository,planId,{filename,address=runtime().address}={}) {
  filename ??= await projectStorePath();
  const {row} = readEntry(filename,repository,planId);
  if (!row) return null;
  check(row.address===address,'原派发使用不同的 Temporal 地址。');
  return usingClient(async (client,connection)=>{
    const execution = await find(client,row.workflowId);
    if (!execution) return dispatchState(row,{running:false,phase:'unconfirmed'});
    return readExecutionState(client,connection,row,execution);
  },address);
}

export async function runGovernanceWorker({filename,activities,address=runtime().address}={}) {
  filename ??= await projectStorePath();
  // 未注入 Activity 时打开登记库：治理树的命名结果按原工作树身份落库。
  const store = activities ? null : openProjectStore(filename);
  const {NativeConnection,Worker} = await import('@temporalio/worker');
  const connection = await NativeConnection.connect({address});
  try {
    const worker = await Worker.create({connection,taskQueue:governanceTaskQueue(filename),
      activities:activities ?? governanceActivities({store}),
      workflowsPath:fileURLToPath(new URL('../engine/document-governance.ts',import.meta.url))});
    await worker.run();
  } finally {await connection.close(); store?.close();}
}
