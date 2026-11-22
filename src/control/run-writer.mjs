import { readFile } from 'node:fs/promises';
import { parseProject } from '../domain/project.mjs';
import { readProject } from './read-project.mjs';
import { releaseWorkspaceWriter, startWorkspaceWriter, writerStatus, writerWorkspace } from '../agents/workspace-writer.mjs';

export async function runWriter(args) {
  const [action, profilePath, identity, workflowId, sliceId, operationId, briefFile] = args;
  const counts = {start: 7, release: 6, status: 3};
  if (args.length !== counts[action]) {
    throw new Error('用法：writer start|status|release <项目清单> <工作树 identity> [Workflow ID 切片 ID 操作 ID [简报文件]]');
  }
  const project = parseProject(JSON.parse(await readFile(profilePath, 'utf8')));
  const target = await writerWorkspace(project, identity);
  const checked = await readProject(profilePath, {worktreePath: target.tree.path});
  if (JSON.stringify(project) !== JSON.stringify(checked)) throw new Error('核对工作树期间项目清单已变化');
  const owner = {workflowId, sliceId, operationId};
  if (action === 'status') return writerStatus(target);
  if (action === 'release') return releaseWorkspaceWriter(target, owner);
  const brief = (await readFile(briefFile, 'utf8')).trim();
  if (!brief) throw new Error('需要非空切片简报');
  const prompt = [brief, '允许变更路径：' + checked.allowedPaths.join('、'),
    '任务 ' + workflowId + '，切片 ' + sliceId + '，本次启动标记 ' + operationId,
    '在当前树提交候选，最终回复末行写 XIESHU_CANDIDATE ' + workflowId + ' <完整SHA>。'].join('\n');
  return startWorkspaceWriter(target, owner, prompt);
}
