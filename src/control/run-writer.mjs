import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { requireSinglePrProfile } from '../domain/project.mjs';
import { admitProjectTask, finishProjectWriter } from './project-admission.mjs';
import { assertWorkspaceWritable, projectStorePath } from '../agents/project-registry.mjs';
import { readProject } from './read-project.mjs';
import { releaseWorkspaceWriter, startWorkspaceWriter, writerStatus, writerWorkspace } from '../agents/workspace-writer.mjs';

export async function runWriter(args, {run} = {}) {
  const [action, profilePath, identity, workflowId, sliceId, operationId, briefFile] = args;
  const counts = {start: 7, release: 6, status: 3};
  if (args.length !== counts[action]) {
    throw new Error('用法：writer start|status|release <项目清单> <工作树 identity> [Workflow ID 切片 ID 操作 ID [简报文件]]');
  }
  const project = requireSinglePrProfile(JSON.parse(await readFile(profilePath, 'utf8')));
  const target = await writerWorkspace(project, identity, run);
  const checked = await readProject(profilePath, {worktreePath: target.tree.path});
  if (JSON.stringify(project) !== JSON.stringify(checked)) throw new Error('核对工作树期间项目清单已变化');
  const owner = {workflowId, sliceId, operationId};
  if (action === 'status') return writerStatus(target);
  const id = 'writer-' + createHash('sha256').update(JSON.stringify([identity, workflowId, sliceId, operationId])).digest('hex');
  if (action === 'release') {
    const result = await releaseWorkspaceWriter(target, owner);
    if (['released', 'already-released'].includes(result.status)) await finishProjectWriter(checked, id);
    return result;
  }
  const brief = (await readFile(briefFile, 'utf8')).trim();
  if (!brief) throw new Error('需要非空切片简报');
  const prompt = [brief, '允许变更路径：' + checked.allowedPaths.join('、'),
    '任务 ' + workflowId + '，切片 ' + sliceId + '，本次启动标记 ' + operationId,
    '在当前树提交候选，最终回复末行写 XIESHU_CANDIDATE ' + workflowId + ' <完整SHA>。'].join('\n');
  try {
    assertWorkspaceWritable(await projectStorePath({required: false}), identity, target.resource.gitDir);
    await admitProjectTask(checked, {id, type: 'writer', workflowId, workspaceIdentity: identity, sliceId, operationId});
    return await startWorkspaceWriter(target, owner, prompt, run);
  } catch (error) {
    if (error.status === 422 && error.code === 'guard-floor-violation') await finishProjectWriter(checked, id);
    throw error;
  }
}
