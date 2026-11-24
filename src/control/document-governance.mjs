import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { governanceLayoutPath, isGovernanceInput, parseGovernanceLayout, planDocumentGovernance } from '../domain/document-governance.mjs';
import { parseProject } from '../domain/project.mjs';
import { api, run } from '../github/api.mjs';
import { readRepoFile, refTip, repositoryInfo } from '../github/project-remote.mjs';

const sha = /^[a-f0-9]{40}$/;

export async function readDocumentGovernance(registered, {request = api} = {}) {
  const {repository,baseBranch} = parseProject(registered.profile);
  const [repo, baseSha] = await Promise.all([repositoryInfo(repository, request), refTip(repository, baseBranch, request)]);
  if (repo?.id !== registered.repositoryId || repo?.full_name?.toLowerCase() !== repository.toLowerCase()) {
    throw new Error('GitHub 仓库身份与项目登记不符');
  }
  if (!sha.test(baseSha ?? '')) throw new Error('目标分支提交不可读');
  const tree = await request(repository, 'git/trees/' + baseSha + '?recursive=1');
  if (!Array.isArray(tree?.tree) || tree.truncated !== false) throw new Error('目标仓目录回读不完整');
  const treePaths = new Map(tree.tree.map(row=>[row.path,row.type]));
  async function readText(row) {
    if (row.type !== 'blob' || !/^100(?:644|755)$/.test(row.mode) || row.size > 100_000) return null;
    const file = await readRepoFile(repository,row.path,baseSha,request);
    if (!file || file.sha !== row.sha || file.text.includes('\0')) throw new Error('治理文件与目标提交的树不符：' + row.path);
    return file.text;
  }
  const mapping = tree.tree.find(row=>row.path===governanceLayoutPath);
  const mappingText = mapping ? await readText(mapping) : undefined;
  if (mapping && mappingText === null) throw new Error('文档落点配置需为普通可读文件');
  let layout;
  try {layout = parseGovernanceLayout(mappingText);}
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('文档落点配置 JSON 格式错误');
  }
  const input = tree.tree.filter(row=>isGovernanceInput(row.path,layout)).sort((a,b)=>a.path.localeCompare(b.path,'en'));
  if (input.length > 32) throw new Error('待检查的治理文件超过 32 个，请先核对项目模板目录');
  const files = new Map(await Promise.all(input.map(async row =>
    [row.path,row === mapping ? mappingText : layout.extra?.includes(row.path) && !/\.md$/i.test(row.path) ? null : await readText(row)])));
  return planDocumentGovernance({repository,baseBranch,baseSha,files,treePaths,layout});
}

export async function applyDocumentGovernance(registered, worktree, id, options) {
  const {report, patch} = await readDocumentGovernance(registered, options);
  if (report.id !== id) throw new Error('治理计划或目标分支已变化，请重新预览');
  if (!patch) return {...report, applied:[]};
  if (!['active','installing','paused'].includes(registered.state)) throw new Error('当前项目阶段不能生成治理文件');
  if (!path.isAbsolute(worktree)) throw new Error('需要目标独立工作树的绝对路径');
  const directory = await realpath(worktree);
  const git = (...args) => run('git',args,directory);
  const [root, branch, head, origin, dirty] = await Promise.all([
    git('rev-parse','--show-toplevel'), git('branch','--show-current'), git('rev-parse','HEAD'),
    git('remote','get-url','origin'), git('status','--porcelain=v1','--untracked-files=all'),
  ]);
  const repo = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/?#]+\/[^/?#]+?)(?:\.git)?$/i.exec(origin)?.[1];
  if (directory !== await realpath(root) || !branch || branch === report.baseBranch ||
      head !== report.baseSha || repo?.toLowerCase() !== report.repository.toLowerCase() || dirty) {
    throw new Error('请使用与计划仓库和基线一致的干净独立分支工作树');
  }
  const temp = await mkdtemp(path.join(tmpdir(),'xieshu-doc-governance-'));
  try {
    const filename = path.join(temp,'governance.patch');
    await writeFile(filename,patch,{mode:0o600});
    await git('apply','--check','--whitespace=nowarn',filename);
    await git('apply','--whitespace=nowarn',filename);
  } catch (error) {
    if (!error.cmd) throw error;
    throw new Error('治理补丁与当前工作树不符，请重新预览并核对文件', {cause:error});
  } finally {
    await rm(temp,{recursive:true,force:true});
  }
  return {...report, applied:report.changes.map(change=>change.path)};
}
