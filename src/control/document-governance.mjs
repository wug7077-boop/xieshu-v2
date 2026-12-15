import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { command, sourceRepo } from '../agents/native-orca.mjs';
import { isGovernanceInput, planDocumentGovernance } from '../domain/document-governance.mjs';
import { parseProject } from '../domain/project.mjs';
import { api, run } from '../github/api.mjs';
import { refTip, repositoryInfo } from '../github/project-remote.mjs';

const sha = /^[a-f0-9]{40}$/;
const execute = promisify(execFile);
const controlTree = fileURLToPath(new URL('../../', import.meta.url));
const githubOrigin = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/?#]+\/[^/?#]+?)(?:\.git)?$/i;
const readDoc = row => row.type === 'blob' && row.mode === '100644' && !(row.size > 100_000);

async function readGitHubWithRetry(request, repository, endpoint) {
  for (let attempt = 0; ; attempt++) {
    try { return await request(repository, endpoint); }
    catch (error) {
      if (!/(?:^|\n)Get "[^"\r\n]+": (?:unexpected )?EOF\s*$/i.test(error.stderr ?? '')) throw error;
      if (attempt === 2) throw new Error('GitHub 读取连接中断，已重试，请重新检查文档。', {cause:error});
      await delay(200 * (attempt + 1));
    }
  }
}

async function readSharedRules() {
  const source = await readFile(new URL('../../docs/document-governance.md', import.meta.url), 'utf8');
  const sharedRules = /^<!-- xieshu:governance:start -->$[\s\S]*?^<!-- xieshu:governance:end -->$/m.exec(source.replaceAll('\r\n','\n'))?.[0];
  if (!sharedRules) throw new Error('协枢文档治理规范缺少接入项目共用规则');
  return sharedRules;
}

async function planSnapshot(repository,baseBranch,baseSha,tree,read,sharedRules) {
  const treePaths = new Map(tree.map(row=>[row.path,row.type]));
  const fileSizes = new Map(tree.filter(row=>row.type==='blob').map(row=>[row.path,row.size]));
  const input = tree.filter(row=>row.type==='blob' && isGovernanceInput(row.path))
    .sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  if (input.length > 160) throw new Error('待核对文档超过 160 份，请使用 agent 在独立工作树按目录分批迁移');
  const files = new Map();
  for (let index=0; index<input.length; index+=8) {
    const batch = await Promise.all(input.slice(index,index+8).map(async row=>[row.path,readDoc(row)?await read(row):null]));
    for (const [name,text] of batch) files.set(name,text?.includes('\0')?null:text);
  }
  return planDocumentGovernance({repository,baseBranch,baseSha,files,treePaths,fileSizes,sharedRules:sharedRules ?? await readSharedRules()});
}

async function hasCommit(directory, commit) {
  try {
    return await run('git',['--no-replace-objects','cat-file','-t',commit],directory) === 'commit';
  } catch (error) {
    if (error.code === 128) return false;
    throw error;
  }
}

async function fetchGitSnapshot(directory, repository, commit) {
  const args = ['-c','http.version=HTTP/1.1','fetch','--quiet','--no-tags','--no-recurse-submodules',
    '--depth=1','https://github.com/'+repository+'.git',commit];
  for (let attempt = 0; ; attempt++) {
    try {
      await execute('git',args,{cwd:directory,timeout:12_000,
        env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});
      return;
    } catch (error) {
      if (!error.killed && !/TLS connection was non-properly terminated|early EOF|connection reset/i.test(error.stderr ?? '')) throw error;
      if (attempt === 1) throw new Error('GitHub Git 快照下载连接中断，未生成治理计划。',{cause:error});
      await delay(250);
    }
  }
}

async function planGitCommit(repository, branch, commit, directory, sharedRules) {
  const tree = (await run('git',['--no-replace-objects','ls-tree','-rztl','--full-tree',commit],directory))
    .split('\0').filter(Boolean).map(line=>{
      const [,mode,type,sha,size,name] = /^(\S+) (\S+) (\S+) +([\d-]+)\t([\s\S]+)$/.exec(line);
      return {path:name,mode,type,sha,size:Number(size)};
    });
  return planSnapshot(repository,branch,commit,tree,async row=>
    (await execute('git',['--no-replace-objects','cat-file','blob',row.sha],{cwd:directory,maxBuffer:105_000})).stdout,sharedRules);
}

async function resolveOrcaObjectDirectory(repository) {
  try {
    const fastRun = (program, args, cwd) => command(program, args, cwd, { timeout: 3000 });
    const repo = await sourceRepo(repository, fastRun);
    return repo?.path ?? null;
  } catch {
    return null;
  }
}

async function attachLocalAlternates(bareDirectory, sourceDirectory) {
  if (!sourceDirectory) return;
  try {
    const commonDir = (await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], sourceDirectory)).trim();
    const objectsDir = path.join(commonDir, 'objects');
    if (existsSync(objectsDir)) {
      await writeFile(path.join(bareDirectory, 'objects', 'info', 'alternates'), objectsDir + '\n');
    }
  } catch {
    // Best-effort local object reuse; fall back to normal shallow fetch.
  }
}

export async function readDocumentGovernance(registered, {
  request = api, objectDirectory, resolveSourceRepo, fetchSnapshot = fetchGitSnapshot,
} = {}) {
  const {repository,baseBranch} = parseProject(registered.profile);
  const read = (owner, endpoint) => readGitHubWithRetry(request, owner, endpoint);
  const [repo, baseSha] = await Promise.all([repositoryInfo(repository, read), refTip(repository, baseBranch, read)]);
  if (repo?.id !== registered.repositoryId || repo?.full_name?.toLowerCase() !== repository.toLowerCase()) {
    throw new Error('GitHub 仓库身份与项目登记不符');
  }
  if (!sha.test(baseSha ?? '')) throw new Error('目标分支提交不可读');

  // Prefer reusing the local Orca source repo object store before controlTree or remote git fetch.
  let localSourceDir = null;
  if (typeof resolveSourceRepo === 'function') {
    try { localSourceDir = await resolveSourceRepo(repository); } catch { localSourceDir = null; }
  } else if (objectDirectory === undefined) {
    localSourceDir = await resolveOrcaObjectDirectory(repository);
  }
  const candidates = [...new Set([localSourceDir, objectDirectory ?? controlTree].filter(Boolean))];
  for (const candidateDir of candidates) {
    if (await hasCommit(candidateDir, baseSha)) {
      return planGitCommit(repository, baseBranch, baseSha, candidateDir);
    }
  }

  const directory = await mkdtemp(path.join(tmpdir(),'xieshu-governance-snapshot-'));
  try {
    await run('git',['init','--bare','--quiet'],directory);
    await attachLocalAlternates(directory, localSourceDir);
    await fetchSnapshot(directory,repository,baseSha);
    if (await run('git',['rev-parse','FETCH_HEAD'],directory) !== baseSha) {
      throw new Error('下载的 Git 快照与目标提交不符');
    }
    return await planGitCommit(repository,baseBranch,baseSha,directory);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
}

const GOVERNANCE_LOG_PATHS = [
  'AGENTS.md', 'CLAUDE.md', 'README.md', 'HANDOFF.md', 'GLOSSARY.md',
  'docs', '.github/ISSUE_TEMPLATE',
];

export async function readRecentGovernanceCommits(directory, { limit = 8 } = {}) {
  if (!directory) return [];
  try {
    const cwd = await realpath(directory);
    const format = '%H%x1f%h%x1f%aI%x1f%an%x1f%s';
    const { stdout } = await execute(
      'git',
      ['log', `-n`, String(limit), `--format=${format}`, '--', ...GOVERNANCE_LOG_PATHS],
      { cwd, maxBuffer: 512 * 1024 },
    );
    return stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        const [commitSha, shortSha, committedAt, author, ...subjectParts] = line.split('\x1f');
        return {
          sha: commitSha,
          shortSha,
          committedAt,
          author,
          subject: subjectParts.join('\x1f'),
        };
      })
      .filter(item => sha.test(item.sha ?? ''));
  } catch {
    return [];
  }
}

export async function readLocalDocumentGovernance(directory, sharedRules) {
  const cwd = await realpath(directory);
  const git = (...args)=>run('git',args,cwd);
  const [root,baseSha,branch,origin] = await Promise.all([
    git('rev-parse','--show-toplevel'),git('rev-parse','HEAD'),git('branch','--show-current'),git('remote','get-url','origin'),
  ]);
  const repository = githubOrigin.exec(origin)?.[1];
  if (cwd !== await realpath(root) || !repository || !sha.test(baseSha)) throw new Error('需要 GitHub 项目的独立工作树根目录');
  return planGitCommit(repository,branch||'HEAD',baseSha,cwd,sharedRules);
}

export async function applyDocumentGovernance(registered, worktree, id, options) {
  const {report, patch} = await readDocumentGovernance(registered, options);
  if (report.id !== id) throw new Error('治理计划或目标分支已变化，请重新预览');
  if (report.blocked) throw new Error('治理计划有冲突，请在独立工作树核对后再迁移');
  if (!patch) return {...report, applied:[]};
  if (!['active','installing','paused'].includes(registered.state)) throw new Error('当前项目阶段不能生成治理文件');
  if (!path.isAbsolute(worktree)) throw new Error('需要目标独立工作树的绝对路径');
  const directory = await realpath(worktree);
  const git = (...args) => run('git',args,directory);
  const [root, branch, head, origin, dirty] = await Promise.all([
    git('rev-parse','--show-toplevel'), git('branch','--show-current'), git('rev-parse','HEAD'),
    git('remote','get-url','origin'), git('status','--porcelain=v1','--untracked-files=all'),
  ]);
  const repo = githubOrigin.exec(origin)?.[1];
  if (directory !== await realpath(root) || !branch || branch === report.baseBranch ||
      head !== report.baseSha || repo?.toLowerCase() !== report.repository.toLowerCase() || dirty) {
    throw new Error('请使用与计划仓库和基线一致的干净独立分支工作树');
  }
  await withGovernancePatch(patch,async filename=>{
    await git('apply','--check','--whitespace=nowarn',filename);
    await git('apply','--whitespace=nowarn',filename);
  });
  return {...report, applied:report.changes.map(change=>change.path)};
}

export async function withGovernancePatch(patch, apply) {
  const temp = await mkdtemp(path.join(tmpdir(),'xieshu-doc-governance-'));
  try {
    const filename = path.join(temp,'governance.patch');
    await writeFile(filename,patch,{mode:0o600});
    return await apply(filename);
  } catch (error) {
    if (!error.cmd) throw error;
    throw new Error('治理补丁与当前工作树不符，请重新预览并核对文件', {cause:error});
  } finally {
    await rm(temp,{recursive:true,force:true});
  }
}
