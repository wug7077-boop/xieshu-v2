import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {validBranch,writeMainline} from '@xieshu-v2/quality-center/records';
import {checkout,checkoutRepository} from './checkout.mjs';
import {refreshCheckouts} from './task-progress.mjs';

// HEAD and its symbolic target must come from a single remote advertisement.
// Never use a tracking ref, the checked-out branch name or a fallback to main.
export function parseRemoteHead(output) {
  const lines = output.trimEnd().split(/\r?\n/);
  const branch = /^ref: refs\/heads\/(.+)\tHEAD$/.exec(lines[0])?.[1];
  const headSha = /^([0-9a-f]{40})\tHEAD$/.exec(lines[1])?.[1];
  if (lines.length !== 2 || !validBranch(branch) || !headSha || /^0+$/.test(headSha)) {
    throw new Error('无法唯一核对远程默认分支和完整提交');
  }
  return {branch,headSha};
}

function local(root,...args) {
  return execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],
    env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1'}}).trim();
}

export function remoteHead(root,repository) {
  if (repository.startsWith('local/')) throw new Error('本地样例缺少远程主线');
  try {
    const url = local(root,'config','--get','remote.origin.url');
    // The remote must still match checkout(). Read it outside the target repo
    // so local URL rewrites and repository-specific commands cannot redirect it.
    const source = url.replace(/\.git$/,'');
    if (!['https://github.com/','git@github.com:','ssh://git@github.com/'].some(prefix=>source === prefix+repository)) {
      throw new Error('远端身份已变化');
    }
    const output = execFileSync('git',['ls-remote','--symref','--exit-code',url,'HEAD'],{
      cwd:tmpdir(),encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20000,maxBuffer:8192,
      env:{PATH:process.env.PATH,HOME:process.env.HOME,SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK,
        GIT_TERMINAL_PROMPT:'0',GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
        GIT_CEILING_DIRECTORIES:tmpdir()},
    });
    return parseRemoteHead(output);
  } catch {
    throw new Error('远程默认分支或提交无法核实，请检查 origin、网络与只读访问权限');
  }
}

export async function refreshMainline({root,directory}) {
  const repository = checkoutRepository(root);
  const head = await observeMainline(root,repository,directory);
  await refreshCheckouts({directory},[{
    repository,root,
    defaultBranch:head.status==='verified'?head.branch:null,
    remoteHeadSha:head.status==='verified'?head.headSha:null,
  }],{merge:true}).catch(()=>{ /* checkout observation never invalidates remote mainline observation */ });
  return head;
}

// Persist every remote observation before accepting or rejecting a run.
// A moved branch invalidates the old selection even when no report is saved.
async function observeMainline(root,repository,directory) {
  if (repository.startsWith('local/')) throw new Error('本地样例没有远程主线，请显式查看开发或历史轮次');
  const observedAt = new Date().toISOString();
  let reference;
  try {
    reference = {...remoteHead(root,repository),status:'verified'};
  } catch {
    reference = {status:'unavailable'};
  }
  return writeMainline(directory,{repository,observedAt,...reference});
}

async function checkedMainline(root,revision,directory) {
  const head = await observeMainline(root,revision.repository,directory);
  if (head.status !== 'verified') throw new Error('远程主线核对失败，已撤销旧基准，请核对 origin 和只读访问权限');
  return head;
}

export async function beginRound(root,revision,kind = 'development',directory) {
  if (!['mainline','development','pr','experiment'].includes(kind)) throw new Error('无效的采集轮次类型');
  if (kind !== 'mainline') {
    const branch = local(root,'branch','--show-current');
    return {kind,...(branch && {branch})};
  }
  if (revision.dirty) throw new Error('远程主线采集需要干净检出');
  const {branch,headSha,observedAt} = await checkedMainline(root,revision,directory);
  if (revision.headSha !== headSha) throw new Error('受测提交与远程默认分支不一致，不能标记主线轮次');
  return {kind,branch,observedAt};
}

export async function finishRound(root,revision,round,directory) {
  if (round.kind !== 'mainline') return;
  const {branch,headSha,observedAt} = await checkedMainline(root,revision,directory);
  const end = checkout(root);
  if (end.dirty || end.repository !== revision.repository || end.headSha !== revision.headSha) {
    throw new Error('采集期间检出发生变化，请重新核对主线');
  }
  if (branch !== round.branch || headSha !== revision.headSha) throw new Error('采集期间远程主线发生变化，请重新核对');
  round.observedAt = observedAt;
}
