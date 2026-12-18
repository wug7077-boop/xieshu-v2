import {execFileSync} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import {openProjectStore} from '../../src/control/project-store.mjs';
import {fromRun,taskLimit,writeTasks} from '@xieshu-v2/quality-runtime/tasks';
import {deliveryFromRun,readCheckouts,workLimit,writeCheckouts,writeWork} from '@xieshu-v2/quality-runtime/work';
import {withLease} from '@xieshu-v2/quality-runtime/files';
import {join} from 'node:path';
import {readQualityRecords} from '@xieshu-v2/quality-center/records';
import {checkoutRepository,inspectLocalMainline} from './checkout.mjs';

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
  const targetSha=project?.headSha;
  if (!project?.root || !targetSha || targetSha===task.mergeSha || (task.headSha && targetSha===task.headSha)) return false;
  try {
    const root=await realpath(project.root);
    if (checkoutRepository(root)!==task.repository) return false;
    execFileSync('git',['--no-replace-objects','merge-base','--is-ancestor',task.mergeSha,targetSha],{
      cwd:root,stdio:'ignore',timeout:3000,env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_NOSYSTEM:'1'}});
    return true;
  } catch {return false;}
}

// SQLite owns the lifecycle. This replaceable projection contains no private prompts,
// worktree locations, raw decisions, access credentials, or unrecognized model text.
export async function refreshTasks({directory,registry},projects=[]) {
  const sources=new Map(projects.map(p=>[p.repository.toLowerCase(),p]));
  return withLease(join(directory,'.quality-tasks.lock'),async()=>{
    const records=await readQualityRecords(directory);
    const visible=new Set(records.snapshots.map(row=>row.catalog.repository));
    const repositories=new Set([...visible].map(repo=>repo.toLowerCase()));
    const mainlines=new Map((records.mainlines??[]).map(row=>[row.repository.toLowerCase(),row]));
    const canonicalNames=new Map();
    for (const repo of visible) canonicalNames.set(repo.toLowerCase(),repo);
    for (const row of records.mainlines??[]) canonicalNames.set(row.repository.toLowerCase(),row.repository);
    for (const row of projects) if (row?.repository) canonicalNames.set(row.repository.toLowerCase(),row.repository);

    const invalidTasks=new Set();
    let workInvalid=false;
    const invalidRepositories=new Set();
    let workTruncated=false;
    const {tasks,workProjects,deliveries}=inspectRegistry(registry,store=>{
      const registered=[];
      try {
        for (const p of store.projects()) {
          if (!p?.profile?.repository || p.profile.repository.startsWith('local/')) continue;
          const repo=p.profile.repository;
          canonicalNames.set(repo.toLowerCase(),repo);
          if (p.state==='active') {
            registered.push({repository:repo,baseBranch:p.profile.baseBranch??null,state:p.state});
          }
        }
      } catch {
        workInvalid=true;
      }

      const taskRows=[];
      for (const repository of repositories) {
        let runs;
        try {
          runs=store.orchestrator.listRuns({repository,qualityOnly:true,rootOnly:true,limit:taskLimit+1});
        } catch (error) {
          // The store decodes JSON for the entire repository in one read.
          if (!(error instanceof SyntaxError) && !/malformed JSON/i.test(error.message)) throw error;
          invalidTasks.add(repository);
          continue;
        }
        for (const run of runs) {
          try {
            const row=executionReceipt(store.orchestrator,run);
            if (repositories.has(row.repository.toLowerCase())) taskRows.push(row);
          } catch {
            // A malformed task must not suppress the other repositories' evidence.
            invalidTasks.add(repository);
          }
        }
        taskRows.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt) || a.taskId.localeCompare(b.taskId));
        taskRows.splice(taskLimit+1);
      }

      // Sync regular deliveries and deploy-verify receipts for all enrolled & observed repositories.
      // Query active runs before ended runs so bounded history never crowds out live work.
      const workRepos=new Set([...repositories,...registered.map(p=>p.repository.toLowerCase()),...mainlines.keys()]);
      const deliveryRows=[];
      const endedStatuses=new Set(['completed','failed','cancelled']);
      for (const repository of workRepos) {
        const seenRuns=new Map();
        try {
          for (const status of [['queued','running','waiting','cancelling'],['completed','failed','cancelled']]) {
            const batch=store.orchestrator.listRuns({repository,status,limit:workLimit+1});
            if (batch.length>workLimit) workTruncated=true;
            for (const run of batch) {
              if (seenRuns.has(run.runId)) invalidRepositories.add(repository);
              seenRuns.set(run.runId,run);
            }
          }
        } catch (error) {
          if (!(error instanceof SyntaxError) && !/malformed JSON/i.test(error.message)) throw error;
          invalidRepositories.add(repository);
          continue;
        }
        const runs=[...seenRuns.values()];
        const deployRuns=[];
        for (const run of runs) {
          if (run.flowType!=='deploy-verify') continue;
          try {
            deployRuns.push({run,steps:store.orchestrator.getSteps(run.runId)});
          } catch {
            invalidRepositories.add(repository);
          }
        }
        const canonical=canonicalNames.get(repository);
        for (const run of runs) {
          if (!['single-pr-delivery','parent-multi-agent'].includes(run.flowType)) continue;
          try {
            const step=id=>store.orchestrator.getStep(run.runId,id);
            const isSinglePr=run.flowType==='single-pr-delivery';
            const openingStep=isSinglePr ? step('opening') : null;
            const checkingCiStep=isSinglePr ? step('checking_ci') : null;
            const recheckingStep=isSinglePr ? step('rechecking') : null;
            const mergeStep=isSinglePr ? step('merging') : null;
            const issue=run.context?.issue;
            const decision=Number.isSafeInteger(issue) && issue>0 && typeof store.issueApproval==='function'
              ? store.issueApproval(canonical??run.repository,issue) : null;
            const sessions=store.orchestrator.listAgentSessions(run.runId);
            const waits=store.orchestrator.listOpenWaits({runId:run.runId});
            const artifacts=store.orchestrator.listArtifacts(run.rootRunId??run.runId)
              .filter(a=>a.runId===run.runId);
            const events=[];
            if (run.context?.repairHistory?.some(entry=>entry.sha===run.context.sha &&
                ['ci-failed','rerun-failed'].includes(entry.reason))) {
              let cursor=0;
              while (true) {
                const page=store.orchestrator.readEventsAfter(cursor,{runId:run.runId},500);
                events.push(...page.filter(event=>event.eventType==='step.completed'));
                if (page.length<500) break;
                cursor=page.at(-1).eventSeq;
              }
            }
            const row=deliveryFromRun(run,{
              repository:canonical??run.repository,
              openingStep,checkingCiStep,recheckingStep,mergeStep,decision,
              sessions,waits,artifacts,events,deployRuns,
            });
            deliveryRows.push(row);
          } catch {
            invalidRepositories.add(repository);
          }
        }
        deliveryRows.sort((a,b)=>Number(endedStatuses.has(a.status))-Number(endedStatuses.has(b.status)) ||
          b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId));
        if (deliveryRows.length>workLimit) {
          workTruncated=true;
          deliveryRows.splice(workLimit);
        }
      }

      return {tasks:taskRows,workProjects:registered,deliveries:deliveryRows};
    });

    if (tasks.length || records.remediation || invalidTasks.size) {
      for (const task of tasks) {
        const source=sources.get(task.repository.toLowerCase());
        const headSha=source?.headSha ?? (mainlines.get(task.repository.toLowerCase())?.status==='verified'
          ? mainlines.get(task.repository.toLowerCase()).headSha : null);
        if (task.mergeSha && await includesMerge({root:source?.root,headSha},task)) {
          task.ancestorOf=headSha;
        }
      }
      await writeTasks(directory,tasks,{invalidRepositories:[...invalidTasks]});
    }

    if (workProjects.length || deliveries.length || records.work || invalidRepositories.size || workInvalid || workTruncated) {
      for (const item of deliveries) {
        if (!item.mergeSha) continue;
        const source=sources.get(item.repository.toLowerCase());
        const ref=mainlines.get(item.repository.toLowerCase());
        const headSha=source?.headSha ?? (ref?.status==='verified' ? ref.headSha : null);
        if (headSha && await includesMerge({root:source?.root,headSha},item)) {
          item.ancestorOf=headSha;
        }
      }
      await writeWork(directory,{projects:workProjects,deliveries,invalidRepositories:[...invalidRepositories],invalid:workInvalid,truncated:workTruncated});
    }
  },{retries:50});
}

// Read-only local mainline checkout inspection for explicitly configured projects.
export async function refreshCheckouts({directory,registry},projects=[],{merge=false}={}) {
  return withLease(join(directory,'.quality-checkouts.lock'),async()=>{
    const records=await readQualityRecords(directory);
    const mainlines=new Map((records.mainlines??[]).map(row=>[row.repository.toLowerCase(),row]));
    const registeredBranches=new Map();
    if (registry) {
      try {
        inspectRegistry(registry,store=>{
          for (const p of store.projects()) {
            if (p?.profile?.repository && p.profile.baseBranch) {
              registeredBranches.set(p.profile.repository.toLowerCase(),p.profile.baseBranch);
            }
          }
        });
      } catch { /* fallback to mainline branch when registry is unavailable */ }
    }
    const prior=merge ? await readCheckouts(directory) : null;
    const invalidRepositories=new Set(prior?.invalidRepositories??[]);
    const byRepo=new Map((prior?.checkouts??[])
      .map(row=>[row.repository.toLowerCase(),row]));
    let invalid=Boolean(merge && prior?.invalid);
    for (const project of projects) {
      if (!project?.repository || project.repository.startsWith('local/')) continue;
      if (project.status==='inactive' || project.status==='unconfigured' || !project.root) continue;
      const key=project.repository.toLowerCase();
      const mainline=mainlines.get(key);
      const verified=mainline?.status==='verified';
      const defaultBranch=project.defaultBranch ?? (verified ? mainline.branch : null) ?? registeredBranches.get(key) ?? null;
      const remoteHeadSha=project.remoteHeadSha ?? (verified ? mainline.headSha : null);
      try {
        const state=inspectLocalMainline(project.root,{
          repository:project.repository,
          defaultBranch,
          remoteHeadSha,
        });
        byRepo.set(key,state);
        invalidRepositories.delete(key);
      } catch {
        byRepo.delete(key);
        invalidRepositories.add(key);
      }
    }
    if (!byRepo.size && !records.checkouts && !invalid && !invalidRepositories.size) return;
    await writeCheckouts(directory,[...byRepo.values()],{invalid,invalidRepositories:[...invalidRepositories],truncated:prior?.truncated});
  },{retries:50});
}
