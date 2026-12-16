import {execFileSync} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import {openProjectStore} from '../../src/control/project-store.mjs';
import {fromRun,taskLimit,writeTasks} from '@xieshu-v2/quality-runtime/tasks';
import {withLease} from '@xieshu-v2/quality-runtime/files';
import {join} from 'node:path';
import {readQualityRecords} from '@xieshu-v2/quality-center/records';
import {checkoutRepository} from './checkout.mjs';

export function inspectRegistry(registry,read) {
  const projectStore=openProjectStore(registry,{readOnly:true});
  try { return read(projectStore); }
  finally {projectStore.close();}
}

export function executionReceipt(store,run) {
  return fromRun(run,run.status==='completed'?store.getStep(run.runId,'merging'):null);
}

// Never infer inclusion from time, PR number, or branch name. No fetch or checkout.
async function includesMerge(project,task) {
  if (!project?.root || !project.headSha || project.headSha===task.mergeSha || project.headSha===task.headSha) return false;
  try {
    const root=await realpath(project.root);
    if (checkoutRepository(root)!==task.repository) return false;
    execFileSync('git',['--no-replace-objects','merge-base','--is-ancestor',task.mergeSha,project.headSha],{
      cwd:root,stdio:'ignore',timeout:3000,env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_NOSYSTEM:'1'}});
    return true;
  } catch {return false;}
}

// SQLite owns the lifecycle. This replaceable projection contains no private prompts,
// worktree locations, raw decisions, access credentials, or unrecognized model text.
export async function refreshTasks({directory,registry},projects=[]) {
  const sources=new Map(projects.map(p=>[p.repository,p]));
  return withLease(join(directory,'.quality-tasks.lock'),async()=>{
    const records=await readQualityRecords(directory);
    const visible=new Set(records.snapshots.map(row=>row.catalog.repository));
    const repositories=new Set([...visible].map(repo=>repo.toLowerCase()));
    let invalid=false;
    const tasks=inspectRegistry(registry,store=>{
      const rows=[];
      for (const repository of repositories) {
        let runs;
        try {
          runs=store.orchestrator.listRuns({repository,qualityOnly:true,rootOnly:true,limit:taskLimit+1});
        } catch (error) {
          // The store decodes JSON for the entire repository in one read.
          if (!(error instanceof SyntaxError) && !/malformed JSON/i.test(error.message)) throw error;
          invalid=true;
          continue;
        }
        for (const run of runs) {
          try {
            const row=executionReceipt(store.orchestrator,run);
            if (visible.has(row.repository)) rows.push(row);
          } catch {
            // A malformed task must not suppress the other repositories' evidence.
            invalid=true;
          }
        }
        rows.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt) || a.taskId.localeCompare(b.taskId));
        rows.splice(taskLimit+1);
      }
      return rows;
    });
    if (!tasks.length && !records.remediation && !invalid) return;
    for (const task of tasks) if (task.mergeSha && await includesMerge(sources.get(task.repository),task)) {
      task.ancestorOf=sources.get(task.repository).headSha;
    }
    await writeTasks(directory,tasks,{invalid});
  },{retries:50});
}
