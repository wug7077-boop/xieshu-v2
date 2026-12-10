import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { governanceTaskQueue, readGovernanceDispatch, startGovernanceDispatch } from '../../src/control/governance-dispatch.mjs';
import { inspectOperations } from '../../src/control/project-health.mjs';
import { projectGitHooks } from '../../src/control/project-git-hooks.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { git, gitResult } from './publication-fixture.mjs';

const address = process.env.TEMPORAL_ADDRESS;
assert.ok(address,'需要独立 Temporal 试验服务');
const directory = await mkdtemp(path.join(tmpdir(),'xieshu-governance-integration-'));
const filename = path.join(directory,'registry.sqlite');
const repository = 'example/document-governance';
const planId = 'a'.repeat(64);
const baseSha = 'b'.repeat(40);
const {profile,repositoryId} = {repositoryId:73,profile:{repository,baseBranch:'main',workflow:'delivery.yml',
  job:'candidate-test',allowedPaths:['README.md']}};
const store = openProjectStore(filename);
store.put({profile,repositoryId,onboardPlan:'initial',state:'installing'});
store.close();
const read = async () => ({report:{id:planId,baseSha,repository,baseBranch:'main',sharedRules:'fixture governance standard',
  dispatchPaths:['docs/document-governance.md'],changes:[{path:'docs/document-governance.md'}],checks:[]},
  scriptPatch:'fixture',scriptPaths:['docs/document-governance.md']});
const repoPath = path.join(directory, 'source');
await mkdir(repoPath);
await git(repoPath, 'init', '-b', 'main');
await git(repoPath, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
const run = async (program, args, cwd) => program === 'git' ? (await gitResult(cwd, ...args)).stdout
  : JSON.stringify({ok: true, result: {repos: [{id: 'source', kind: 'git', path: repoPath,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}}]}});
const options = {filename,address,read,run};
const counts = {create:0,recover:0,script:0,launch:0,reconcileLaunch:0};
const workspace = {identity:'fixture-tree',id:'native-receipt',path:'/fixture/docs',branch:'fixture-branch'};
const sessionId = 'fixed-claude-session';
// 候选带一个计划外路径及其差异，经 Workflow 状态和进度回读原样返回给维护者。
const candidate = {sha:'c'.repeat(40),paths:['docs/document-governance.md','docs/other/links.md'],
  unplanned:[{path:'docs/other/links.md',diff:'diff --git a/docs/other/links.md b/docs/other/links.md\n+链接已更新\n'}]};
const connection = await NativeConnection.connect({address});
try {
  const worker = await Worker.create({connection,taskQueue:governanceTaskQueue(filename),
    workflowsPath:fileURLToPath(new URL('../../src/engine/document-governance.ts',import.meta.url)),
    activities:{
      async createGovernanceWorkspace() {
        counts.create++;
        throw new Error('fixture: create took effect, receipt lost');
      },
      async recoverGovernanceWorkspace() {
        counts.recover++;
        return {status:'ok',workspace};
      },
      async runGovernanceScript(task,tree) {
        assert.deepEqual(tree,workspace);
        assert.deepEqual(task.allowedPaths,['docs/document-governance.md']);
        counts.script++;
        return {status:'ok',count:1};
      },
      async launchGovernanceClaude(task) {
        assert.ok(task.prompt.includes(task.sharedRules));
        if (!counts.launch) {
          counts.launch++;
          return {status:'pending',reason:'fixture: launch took effect, receipt lost'};
        }
        counts.reconcileLaunch++;
        return {status:'ok',sessionId};
      },
      async readGovernanceCandidate(task,tree,observed) {
        assert.deepEqual(tree,workspace);
        assert.equal(observed,sessionId);
        return {status:'ok',candidate};
      },
    }});
  await worker.runUntil(async()=>{
    await assert.rejects(startGovernanceDispatch(repository,planId,'d'.repeat(40),options),/计划或目标分支已变化/);
    assert.equal(await readGovernanceDispatch(repository,planId,options),null);
    const configured = openProjectStore(filename);
    let project;
    try {
      project = {...configured.get(repository),state:'active'};
      const {projectId} = configured.put(project);
      configured.putContainerConfigOverride(projectId, 'single-pr-default',
        {set: {guardFloor: {deny: ['.github/workflows/'], allow: ['docs/']}}}, {expectedRevision: 0});
    } finally { configured.close(); }
    const install = () => projectGitHooks('install', project, {run, filename});
    const {hooksPath} = await install();
    await writeFile(path.join(hooksPath, 'src/agents/git-hook-check.mjs'), '// old hook closure\n');
    await assert.rejects(startGovernanceDispatch(repository,planId,baseSha,options), /先运行 .*git-hooks install.*重装/);
    assert.equal((await readGovernanceDispatch(repository,planId,options)).phase,'unconfirmed');
    assert.deepEqual(counts,{create:0,recover:0,script:0,launch:0,reconcileLaunch:0});
    await install();
    const first = await startGovernanceDispatch(repository,planId,baseSha,options);
    const duplicate = await startGovernanceDispatch(repository,planId,baseSha,options);
    assert.equal(first.runId,duplicate.runId);
    let result;
    const until = Date.now()+40_000;
    while (Date.now()<until) {
      result = await readGovernanceDispatch(repository,planId,options);
      if (!result.running) break;
      await delay(1000);
    }
    assert.equal(result.phase,'ready');
    assert.equal(result.runId,first.runId);
    assert.equal(result.scriptCount,1);
    assert.deepEqual(result.workspace,workspace);
    assert.equal(result.sessionId,sessionId);
    assert.deepEqual(result.candidate,candidate);
    assert.deepEqual(result.events.map(event=>event.phase),['registered','creating-worktree','recovering-worktree',
      'applying-script','starting-claude','recovering-claude','agent-working','ready']);
    assert.deepEqual(counts,{create:1,recover:1,script:1,launch:1,reconcileLaunch:1});
    const after = await startGovernanceDispatch(repository,planId,baseSha,{...options,read:()=>assert.fail('不能重新核对原派发')});
    assert.equal(after.runId,first.runId);
    const registry = openProjectStore(filename,{readOnly:true});
    const rows = registry.operations(repository);
    registry.close();
    assert.equal(rows.length,1);
    const [operation] = await inspectOperations(rows);
    assert.equal(operation.state,'done');
    assert.equal(operation.runId,first.runId);
    console.log(JSON.stringify({runId:first.runId,counts,result},null,2));
  });
} finally {
  await connection.close();
  await rm(directory,{recursive:true,force:true});
}
