import { command, check, orca, sourceRepo } from '../agents/native-orca.mjs';
import { startWorkspaceWriter, writerWorkspace } from '../agents/workspace-writer.mjs';
import { applyWorktreeDisplayName, observeWorktreeDisplayName } from '../agents/worktree-name.mjs';
import { observeBoundCandidate } from '../agents/orca.mjs';
import { governanceDisplayName, worktreeMarker } from '../domain/worktree-naming.mjs';
import { governanceTreeNaming, recordTreeNaming } from './worktree-naming.mjs';
import { repositoryInfo, refTip } from '../github/project-remote.mjs';
import { singlePrPathFloor } from './project-store.mjs';
import { bindWorktreeScope, evaluateCommitPaths, nulPaths } from '../domain/path-policy.mjs';
import { readLocalDocumentGovernance, withGovernancePatch } from './document-governance.mjs';
import { isProjectGitHooksEnabled, isWorktreeDisplayNameEnabled, readExecutionConfig } from './config-read.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { requireCurrentPathScopeHooks } from './project-git-hooks.mjs';

// 注入了登记库时读那一份：治理 Worker 的登记库不一定是环境变量指向的默认登记。
const hooksEnabled = (task, store) => {
  const {repository, containerId = 'single-pr-default'} = task;
  return store ? isProjectGitHooksEnabled(store, repository, containerId)
    : readExecutionConfig(undefined, registry => isProjectGitHooksEnabled(registry, repository, containerId));
};

export function governanceActivities({ run = command, readLocal = readLocalDocumentGovernance,
  writer = startWorkspaceWriter, observe = observeBoundCandidate, repoInfo = repositoryInfo, tip = refTip,
  hooksEnabled: gitHooksEnabled = hooksEnabled, store = null, agentProfile } = {}) {
  const isNamingEnabled = () => store ? isWorktreeDisplayNameEnabled(store) : true;
  const baseRef = task => 'refs/remotes/origin/' + task.baseBranch;
  const marker = task => worktreeMarker('governance', task.id);
  const git = (tree,...args) => run('git',args,tree.path);
  const paths = output => output.split('\0').filter(Boolean).sort();
  const same = (left,right) => JSON.stringify(left) === JSON.stringify(right);
  const diffLimit = 4000;
  const diffFiles = 16;
  const diffOmitted = '… 计划外改动超过 ' + diffFiles + ' 个文件，此文件的差异未记录，请在本地候选中查看。';

  function checkPathFloor(task, changed) {
    if (!task.pathFloor) return;
    const policy = bindWorktreeScope(task.repository, task.id, undefined, task.pathFloor);
    const {outside, sensitive} = evaluateCommitPaths(changed, policy);
    const blocked = [...new Set([...outside, ...sensitive.map(entry => entry.path)])];
    check(!blocked.length, '治理改动超出登记的路径 Floor：' + blocked.join('、'));
  }

  async function bind(task, tree) {
    check(tree?.identity?.key && tree.branch === 'refs/heads/' + task.branch &&
      tree.baseRef === baseRef(task) && tree.comment === marker(task), 'Orca 工作树与原治理操作不符');
    const target = await writerWorkspace(task,tree.identity.key,run);
    check(target.tree.id === tree.id && target.tree.comment === marker(task) &&
      target.tree.branch === 'refs/heads/' + task.branch && target.tree.baseRef === baseRef(task), 'Orca 工作树回读不一致');
    return target;
  }

  async function prepared(task,tree) {
    const target = await bind(task,tree);
    const head = (await git(target.tree,'rev-parse','HEAD')).trim();
    if (head !== task.baseSha) return {status:'blocked',reason:'工作树基线已变化，请重新检查目标分支。'};
    return { status:'ok', workspace:{identity:tree.identity.key,id:tree.id,path:target.tree.path,branch:task.branch} };
  }

  const decisions = error => ({ status:'blocked', reason:error.message });

  return {
    async createGovernanceWorkspace(task) {
      const enableDisplayName = isNamingEnabled();
      let repo;
      try {
        const [remote,base,source] = await Promise.all([
          repoInfo(task.repository),tip(task.repository,task.baseBranch),sourceRepo(task.repository,run),
        ]);
        check(remote?.id === task.repositoryId && remote?.full_name?.toLowerCase() === task.repository.toLowerCase() &&
          base === task.baseSha,'仓库身份或目标 SHA 已变化，请重新检查文档。');
        repo = source;
        check(!(await run('git',['branch','--list','--format=%(refname)',task.branch],repo.path)).trim(),
          '同名治理分支已存在，请核对原工作树。');
      } catch (error) { return decisions(error); }

      const {result} = await orca(run,['worktree','create','--repo','id:'+repo.id,'--name','治理-'+task.id.slice(-12),
        '--branch',task.branch,'--base-branch',baseRef(task),'--comment',marker(task),'--no-parent','--setup','skip'],repo.path);
      // 新治理树命名；有登记库时把结果落库。命名或记录失败都不影响派发。
      const plannedName = governanceDisplayName(task.baseBranch,task.planId);
      const naming = {plannedName, result: enableDisplayName
        ? await applyWorktreeDisplayName({identity:result.worktree.identity.key, name:plannedName, marker:marker(task),
          branch:'refs/heads/'+task.branch, cwd:repo.path},{run})
        : {status:'skipped',reason:'plugin-disabled'}};
      if (store) await recordTreeNaming(store,governanceTreeNaming(task,result.worktree,naming),naming.result);
      return prepared(task,result.worktree);
    },

    async recoverGovernanceWorkspace(task) {
      const repo = await sourceRepo(task.repository,run);
      const {result} = await orca(run,['worktree','list','--repo','id:'+repo.id],repo.path);
      if (result.truncated) return {status:'pending',reason:'暂未取得完整的 Orca 工作树回执。'};
      const found = result.worktrees.filter(tree=>tree.branch==='refs/heads/'+task.branch);
      if (!found.length) return {status:'pending',reason:'原建树操作暂未回读到，已保留同一派发。'};
      if (found.length!==1 || !found[0].identity?.key) return {status:'blocked',reason:'原治理工作树无法唯一确认。'};
      const {result:{worktree}} = await orca(run,['worktree','show','--worktree','identity:'+found[0].identity.key],repo.path);
      if (worktree?.comment!==marker(task)) return {status:'blocked',reason:'同名工作树缺少原操作标记。'};
      // 既有治理树续办沿原校验：只按现值记录，不改名。
      if (store) await recordTreeNaming(store,governanceTreeNaming(task,worktree,{plannedName:governanceDisplayName(task.baseBranch,task.planId)}),
        observeWorktreeDisplayName({current:worktree.displayName,initialName:'治理-'+task.id.slice(-12),enableDisplayName:isNamingEnabled()}));
      return prepared(task,worktree);
    },

    async runGovernanceScript(task,workspace) {
      try {
        const target = await bind(task,{...workspace,identity:{key:workspace.identity},branch:'refs/heads/'+workspace.branch,
          baseRef:baseRef(task),comment:marker(task)});
        const tree = target.tree;
        check((await git(tree,'rev-parse','HEAD')).trim()===task.baseSha,'脚本执行前工作树基线已变化。');
        const [staged,unstaged,untracked] = await Promise.all([
          git(tree,'diff','--cached','--no-renames','--name-only','-z'),
          git(tree,'diff','--no-renames','--name-only','-z'),
          git(tree,'ls-files','--others','--exclude-standard','-z'),
        ]);
        check(!unstaged && !untracked,'工作树已有非治理脚本的改动。');
        if (!task.scriptPatch) {
          check(!staged,'工作树已有暂存改动。');
          return {status:'ok',count:0};
        }
        checkPathFloor(task, task.scriptPaths);
        await withGovernancePatch(task.scriptPatch,async filename=>{
          if (staged) {
            check(same(paths(staged),task.scriptPaths),'暂存路径与原脚本计划不一致。');
            await git(tree,'apply','--cached','--reverse','--check','--whitespace=nowarn',filename);
          } else {
            await git(tree,'apply','--index','--check','--whitespace=nowarn',filename);
            await git(tree,'apply','--index','--whitespace=nowarn',filename);
          }
        });
        return {status:'ok',count:task.scriptPaths.length};
      } catch (error) { return decisions(error); }
    },

    async launchGovernanceClaude(task,workspace) {
      const target = await bind(task,{...workspace,identity:{key:workspace.identity},branch:'refs/heads/'+workspace.branch,
        baseRef:baseRef(task),comment:marker(task)});
      const floor = task.pathFloor ?? (store && singlePrPathFloor(store, store.get(task.repository)));
      const binding = (task.pathFloor || await gitHooksEnabled(task, store)) ? {role: 'governance', baseSha: task.baseSha,
        pathPolicy: bindWorktreeScope(task.repository, task.id, undefined, floor ?? undefined)} : undefined;
      try {
        await requireCurrentPathScopeHooks(task.repository, binding?.pathPolicy, {run, source: target.repo,
          installationRequested: () => !task.pathFloor || gitHooksEnabled(task, store)});
      } catch (error) {
        if (error.code === 'path-scope-hook-upgrade-required') return {status: 'pending', reason: error.message};
        throw error;
      }
      const reservation = store?.operation(task.repository, task.id);
      // A legacy reservation predates profiles and still uses its original launch path.
      const profile = task.agentProfile ?? agentProfile ?? (reservation ? reservation.managed?.agentProfile
        : store && resolveRoleAgentProfile(store, 'governance', {repository: task.repository, strictEnv: true}));
      const launch = await writer(target,{workflowId:task.id,sliceId:'governance',operationId:task.planId,binding},task.prompt,run,profile ?? undefined);
      if (launch.status==='confirmed') return {status:'ok',sessionId:launch.holder.sessionId};
      return {status:'pending',reason:launch.reason ?? '正在回读同一工作树上的执行会话。'};
    },

    async readGovernanceCandidate(task,workspace,sessionId) {
      const candidate = await observe({workflowId:task.id, repository:task.repository, workspaceIdentity:workspace.identity,
        branch:workspace.branch,sessionId, commandRunner:(program,args,options)=>run(program,
          program==='git'?args:[...args,'--environment','local'],options.cwd)},workspace.path);
      if (!candidate.done) return {status:'pending'};
      if (!candidate.report || candidate.report.reportFor!==task.id || candidate.report.sha!==candidate.head) {
        return {status:'pending',reason:'原会话还没有回报与工作树 HEAD 一致的候选。'};
      }
      try {
        const sha = candidate.head;
        check(sha!==task.baseSha,'候选没有治理改动。');
        await git(workspace,'merge-base','--is-ancestor',task.baseSha,sha);
        const diff = await git(workspace,'diff','--raw','--no-renames','--no-abbrev','-z','--ignore-submodules=none',task.baseSha,sha);
        const pairs = diff.split('\0');
        const changed = [];
        for (let i=0;i<pairs.length-1;i+=2) {
          const [record,file] = pairs.slice(i,i+2);
          check(/^:\d{6} (?:100644|000000) [a-f0-9]{40} [a-f0-9]{40} [AMD]$/.test(record),'候选含不支持文件类型的改动。');
          changed.push(file);
        }
        checkPathFloor(task, changed);
        if (task.pathFloor) {
          const history = await git(workspace,'--no-replace-objects','log','--full-history','--no-show-signature','--no-notes',
            '--format=','--diff-merges=combined','--no-renames','--name-only','-z','--ignore-submodules=none',task.baseSha + '..' + sha,'--');
          checkPathFloor(task, nulPaths(history));
        }
        check(changed.length>0 && !(await git(workspace,'status','--porcelain=v1','-z','--untracked-files=all')),
          '候选为空或工作树仍有未提交改动。');
        const {report} = await readLocal(workspace.path,task.sharedRules);
        check(report.baseSha===sha && !report.blocked && !report.changes.length,'候选仍有文档治理待处理项。');
        // A path outside the plan no longer rejects the candidate: its change is recorded for review.
        // 差异随候选进入 Workflow 历史，总量有界：超出预算的文件只记路径。
        const unplanned = [];
        for (const [index,file] of changed.filter(file=>!task.allowedPaths.includes(file)).sort().entries()) {
          const text = index < diffFiles ? await git(workspace,'diff','--no-renames','--no-color','--no-ext-diff','--no-textconv','--ignore-submodules=none',
            task.baseSha,sha,'--',file) : '';
          unplanned.push({path:file,diff:!text ? diffOmitted : text.length>diffLimit ? text.slice(0,diffLimit)+'\n… 差异已截断' : text});
        }
        return {status:'ok',candidate:{sha,paths:changed.sort(),unplanned}};
      } catch (error) {
        return {status:'blocked',reason:error.message};
      }
    },
  };
}
