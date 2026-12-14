import { createHash } from 'node:crypto';
import { api } from './api.mjs';

const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
export const githubStatus = error => Number(/\(HTTP (\d{3})\)/.exec(error?.stderr ?? '')?.[1]);
export const workflowPath = project => '.github/workflows/' + project.workflow;

export async function optional(request) {
  try { return await request; }
  catch (error) {
    if (githubStatus(error) === 404) return null;
    throw error;
  }
}

export function repositoryInfo(repository, request = api) {
  return request(repository, '');
}

export async function refTip(repository, branch, request = api) {
  const ref = await optional(request(repository, 'git/ref/heads/' + encodePath(branch)));
  return ref?.ref === 'refs/heads/' + branch && ref.object?.type === 'commit' ? ref.object.sha : null;
}

export const NON_REGULAR_REPO_FILE = 'NON_REGULAR_REPO_FILE';

export async function readRepoFile(repository, path, ref, request = api) {
  const file = await optional(request(repository, 'contents/' + encodePath(path) + '?ref=' + encodeURIComponent(ref)));
  if (!file) return null;
  if (file.type !== 'file' || file.encoding !== 'base64' || file.target || file.submodule_git_url) {
    throw Object.assign(new Error('需要普通仓库文件：' + path), {code: NON_REGULAR_REPO_FILE});
  }
  return {sha: file.sha, text: Buffer.from(file.content, 'base64').toString('utf8')};
}

export function mutation(request, repository, endpoint, method, fields) {
  return request(repository, endpoint, '--method', method,
    ...Object.entries(fields).flatMap(([name, value]) => ['-f', name + '=' + value]));
}

export async function pullForBranch(change, branch, marker, request = api) {
  const {repository, baseBranch} = change;
  const owner = repository.split('/')[0];
  const query = new URLSearchParams({state: 'all', head: owner + ':' + branch, per_page: '100'});
  const pulls = await request(repository, 'pulls?' + query);
  const related = pulls.filter(pull => pull.head?.ref === branch);
  const owned = related.filter(pull => pull.head.repo?.full_name?.toLowerCase() === repository.toLowerCase() &&
    pull.base?.ref === baseBranch && pull.body?.includes(marker));
  if (related.length !== owned.length || owned.length > 1) throw new Error('管理分支关联的 PR 与原操作不符');
  return owned[0] ?? null;
}

function isExpected(file, change) {
  return change.after === null ? !file : file?.text === change.after;
}

// Each remote branch is unique to the approved plan. Contents updates use the
// observed blob SHA as their compare-and-swap token.
async function requireOriginalRepository(change, request) {
  const current = await repositoryInfo(change.repository, request);
  if (current.id !== change.repositoryId || current.full_name?.toLowerCase() !== change.repository.toLowerCase() ||
      current.archived || current.disabled) {
    throw new Error('修改目标的 GitHub 仓库身份已变化或已停用');
  }
}

function projectBranch(change, id) {
  return 'xieshu/project-' + createHash('sha256').update(id + '\0' + change.path).digest('hex').slice(0, 32);
}

function projectMarker(id) {
  return '<!-- xieshu-project ' + id + ' -->';
}

export async function readProjectChange(change, id, request = api) {
  await requireOriginalRepository(change, request);
  const branch = projectBranch(change, id);
  const marker = projectMarker(id);
  const pull = await pullForBranch(change, branch, marker, request);
  return pull ? pullReceipt(pull, change, branch, marker, request) : null;
}

export async function submitProjectChange(change, id, request = api) {
  await requireOriginalRepository(change, request);
  const {repository, baseBranch, path, before, after} = change;
  const branch = projectBranch(change, id);
  const marker = projectMarker(id);
  let pull = await pullForBranch(change, branch, marker, request);
  if (pull) return pullReceipt(pull, change, branch, marker, request);

  const base = await refTip(repository, baseBranch, request);
  if (!base) throw new Error('目标分支不存在');
  const original = await readRepoFile(repository, path, base, request);
  if ((original?.sha ?? null) !== before) throw new Error('待修改的文件已变化，请重新生成计划');

  let tip = await refTip(repository, branch, request);
  if (!tip) {
    try { await mutation(request, repository, 'git/refs', 'POST', {ref: 'refs/heads/' + branch, sha: base}); }
    catch (error) {
      tip = await refTip(repository, branch, request);
      if (!tip) throw error;
    }
    tip ??= await refTip(repository, branch, request);
    if (!tip) throw new Error('待核对远端分支创建结果');
  }
  const endpoint = 'contents/' + encodePath(path);
  const existing = await readRepoFile(repository, path, tip, request);
  if (!isExpected(existing, change)) {
    if ((existing?.sha ?? null) !== before || tip !== base && tip !== change.baseSha) {
      throw new Error('管理分支被修改，待人工核对');
    }
    const fields = {message: 'Manage Xieshu project integration', branch, ...(before && {sha: before})};
    try {
      await mutation(request, repository, endpoint, after === null ? 'DELETE' : 'PUT',
        after === null ? fields : {...fields, content: Buffer.from(after).toString('base64')});
    } catch (error) {
      const updated = await refTip(repository, branch, request);
      if (!updated || !isExpected(await readRepoFile(repository, path, updated, request), change)) throw error;
    }
  }
  const afterTip = await refTip(repository, branch, request);
  if (!afterTip || !isExpected(await readRepoFile(repository, path, afterTip, request), change)) {
    throw new Error('待核对管理分支文件');
  }
  await verifyChangeHead(change, branch, afterTip, request);
  if (await refTip(repository, branch, request) !== afterTip) {
    throw new Error('管理分支在建 PR 前发生变化');
  }
  try {
    pull = await mutation(request, repository, 'pulls', 'POST', {
      title: after === null ? 'Remove Xieshu project configuration' : 'Configure Xieshu project integration',
      body: marker + '\n\n由协枢项目管理提交。请核对所列文件后在 GitHub 审核。',
      head: branch, base: baseBranch,
    });
  } catch (error) {
    pull = await pullForBranch(change, branch, marker, request);
    if (!pull) throw error;
  }
  return pullReceipt(pull, change, branch, marker, request);
}

async function verifyChangeHead(change, branch, head, request) {
  const {repository, baseBranch, path} = change;
  const query = encodeURIComponent(baseBranch) + '...' + encodeURIComponent(head);
  const comparison = await request(repository, 'compare/' + query);
  const files = comparison.files;
  const expected = change.after === null ? 'removed' : change.before === null ? 'added' : 'modified';
  if (files?.length !== 1 || files[0]?.filename !== path || files[0].status !== expected) {
    throw new Error('管理分支相对目标分支的变更范围不符：' + branch);
  }
}

async function pullReceipt(pull, change, branch, marker, request) {
  const {repository, baseBranch, path} = change;
  if (!Number.isSafeInteger(pull.number) || pull.head?.ref !== branch ||
      pull.head.repo?.full_name?.toLowerCase() !== repository.toLowerCase() || pull.base?.ref !== baseBranch) {
    throw new Error('PR 回执与管理分支不符');
  }
  const detail = await request(repository, 'pulls/' + pull.number);
  if (detail.number !== pull.number || detail.head?.sha !== pull.head.sha || detail.head.ref !== branch ||
      detail.head.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      detail.base?.ref !== baseBranch || !detail.body?.includes(marker)) throw new Error('PR 绑定已变化，请重新核对');
  if (detail.state === 'open') {
    await verifyChangeHead(change, branch, detail.head.sha, request);
    if (!isExpected(await readRepoFile(repository, path, detail.head.sha, request), change)) {
      throw new Error('管理 PR 内容已变化');
    }
  }
  return {repository, path, number: pull.number, head: detail.head.sha, url: detail.html_url,
    state: detail.merged ? 'merged' : detail.state};
}
