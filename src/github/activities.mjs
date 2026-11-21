import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { candidateMergeGate } from '../domain/shadow.mjs';

const exec = promisify(execFile);
const repository = 'wug7077-boop/xieshu-v2-pilot';
const branch = process.env.PILOT_BRANCH || 'pilot/single-pr';
const base = 'main';
const hex = value => /^[a-f0-9]{40}$/.test(value ?? '');
const url = 'https://github.com/' + repository + '.git';
const marker = id => '<!-- xieshu-v2-pilot ' + id + ' -->';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

async function run(program, args, cwd) {
  const {stdout} = await exec(program, args, {cwd, timeout:45_000, maxBuffer:2_000_000});
  return stdout.trim();
}

function api(endpoint, ...args) {
  return run('gh', ['api', '--hostname', 'github.com', 'repos/' + repository + '/' + endpoint, ...args]).then(JSON.parse);
}

async function context(input, sha) {
  const cwd = process.env.PILOT_WORKTREE;
  check(cwd && input.repository === repository && input.baseBranch === base && input.branch === branch &&
    input.workflowId === process.env.PILOT_WORKFLOW_ID && /^[\w.-]{1,128}$/.test(input.workflowId) &&
    input.workspaceIdentity === process.env.PILOT_WORKSPACE_ID && !!input.workspaceIdentity && hex(sha), '试点仓库、工作树或候选绑定不符');
  const cli = process.env.ORCA_CLI_COMMAND || 'orca-ide';
  check(!input.sessionId || (input.sessionId === process.env.PILOT_SESSION_ID && /^pilot\/[a-zA-Z0-9._-]+$/.test(branch)), '自动切片会话或工作分支不符');
  const native = JSON.parse(await run(cli, ['worktree','show','--worktree','path:' + cwd,'--json']));
  const tree = native.result?.worktree;
  check(native.ok && tree?.identity?.key === input.workspaceIdentity && tree.path === cwd &&
    tree.branch === 'refs/heads/' + branch, 'Orca 工作区身份、分支或路径不符');
  const git = (...args) => run('git', args, cwd);
  check(await git('remote','get-url','origin') === url && await git('symbolic-ref','--short','HEAD') === branch, 'Git 写入目标不符');
  return git;
}

function boundPull(pr, input) {
  return pr?.head?.repo?.full_name === repository && pr.base?.repo?.full_name === repository &&
    pr.head.ref === branch && pr.base.ref === base && pr.body?.includes(marker(input.workflowId));
}

async function readPull(pr, input) {
  check(Number.isSafeInteger(pr) && pr > 0, 'PR 编号无效');
  const pull = await api('pulls/' + pr);
  check(boundPull(pull,input), 'PR 与试点仓库、分支或原流程不符');
  return pull;
}

export async function publishCandidate(input, sha) {
  const git = await context(input, sha);
  check(await git('rev-parse','HEAD') === sha, '本地工作树候选已经变化');
  await git('fetch',url,'refs/heads/main');
  const baseHead = await git('rev-parse','FETCH_HEAD');
  await git('merge-base','--is-ancestor',baseHead,sha);
  if (input.baseSha) {
    check(hex(input.baseSha), '初始基线不是完整 SHA');
    await git('merge-base','--is-ancestor',input.baseSha,sha);
  }
  const paths = (await git('diff','--no-renames','--name-only',baseHead,sha)).split('\n');
  check(paths.length && paths.every(path => ['sum.mjs','test/sum.test.mjs','test/sum-all.test.mjs','test/sumAll.test.mjs'].includes(path)), '变更超出试点任务或修改了受信任 CI');
  const params = new URLSearchParams({state:'all',head:repository.split('/')[0] + ':' + branch,base});
  const list = await api('pulls?' + params);
  check(list.length <= 1 && (!list.length || (boundPull(list[0],input) && list[0].state === 'open')), '原 PR 已关闭或分支已被占用');
  await git('push',url,sha + ':refs/heads/' + branch);
  let pr = list[0];
  if (!pr) {
    pr = await api('pulls','--method','POST','-f','head=' + branch,'-f','base=' + base,
      '-f','title=协枢单 PR 交付 · ' + input.workflowId,'-f','body=' + marker(input.workflowId) + '\n验证失败候选反馈、修复与人工批准后按 SHA 合并。');
    if (process.env.PILOT_LOSE_CREATE_REPLY === '1') throw new Error('试点故障注入：托管端建 PR 后丢失响应');
  }
  const confirmed = await readPull(pr.number,input);
  check(confirmed.state === 'open' && confirmed.head.sha === sha, '未能回读原 PR 和候选');
  return {pr:confirmed.number,head:sha};
}

export async function inspectCandidate(input, pr, sha) {
  await context(input,sha);
  const pull = await readPull(pr,input);
  const result = {head:pull.head.sha, checkUrl:null};
  if (pull.head.sha !== sha || pull.state !== 'open') return {...result,status:'stale'};
  // Select the trusted workflow and the latest PR run for this branch and commit.
  const query = new URLSearchParams({event:'pull_request',head_sha:sha,branch,per_page:'100'});
  const {workflow_runs:runs} = await api('actions/workflows/pilot.yml/runs?' + query);
  const eligible = runs.filter(r => r.head_sha === sha && r.head_repository?.full_name === repository &&
    r.head_branch === branch && r.event === 'pull_request' && r.pull_requests?.some(p => p.number === pr && p.base.ref === base));
  const latest = eligible.sort((a,b) => b.id-a.id || b.run_attempt-a.run_attempt)[0];
  if (!latest) return {...result,status:'pending'};
  result.checkUrl = latest.html_url;
  if (latest.status !== 'completed') return {...result,status:'pending'};
  if (!['success','failure','timed_out'].includes(latest.conclusion)) return {...result,status:'stale'};
  if (latest.conclusion !== 'success') return {
    ...result, status:'failed', summary:'GitHub Actions ' + latest.name + ' · attempt ' + latest.run_attempt + ' · ' + latest.conclusion +
      '。查看所附 run 的失败步骤，修复后在同一分支提交并回报新候选。'
  };
  const jobs = await api('actions/runs/' + latest.id + '/attempts/' + latest.run_attempt + '/jobs');
  const job = jobs.jobs.find(j => j.name === 'candidate-test');
  return {...result,status:job?.conclusion === 'success' && job.head_sha === sha ? 'passed' : 'failed'};
}

export async function mergeCandidate(input, pr, sha) {
  const approval = input.approval;
  check(approval?.repository === repository && approval.pr === pr && approval.sha === sha &&
    typeof approval.decisionId === 'string' && approval.decisionId.trim().length > 0, '人工决定与仓库、PR 或 SHA 不匹配');
  const file = process.env.PILOT_APPROVAL_FILE;
  check(file, '缺少操作员决定记录位置');
  const record = JSON.parse(await readFile(file,'utf8'));
  check(record.action === 'merge' && record.workflowId === input.workflowId &&
    record.repository === repository && record.pr === pr && record.sha === sha &&
    record.decisionId === approval.decisionId && typeof record.source === 'string' && record.source.trim(),
    '原始用户决定未与当前动作绑定');
  await context(input,sha);
  const pull = await readPull(pr,input);
  check(pull.head.sha === sha, '批准的候选已过期');
  if (!pull.merged) {
    const observed = await inspectCandidate(input,pr,sha);
    check(candidateMergeGate({repository,pr,sha,currentHead:pull.head.sha,approval,check:observed}) === 'eligible', '当前候选、检查与人工决定未对齐');
    const merged = await api('pulls/' + pr + '/merge','--method','PUT','-f','sha=' + sha,'-f','merge_method=merge');
    check(merged.merged, '托管端未确认合并');
  }
  const receipt = await readPull(pr,input);
  check(receipt.merged && receipt.head.sha === sha && hex(receipt.merge_commit_sha), '无法确认原候选的合并回执');
  return {mergeSha:receipt.merge_commit_sha};
}
