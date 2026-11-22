import { allowsChangedPaths } from './project.mjs';

const identifier = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const sliceFields = ['allowedPaths', 'baseSha', 'brief', 'id', 'workspaceIdentity'];

export function parseSlicePlan(workflowId, value, project) {
  if (typeof workflowId !== 'string' || !identifier.test(workflowId)) throw new Error('父任务 ID 无效');
  if (Object.keys(value ?? {}).join() !== 'slices' || !Array.isArray(value.slices) || value.slices.length !== 2) {
    throw new Error('计划必须提供两个切片');
  }
  const slices = value.slices.map(slice => {
    if (Object.keys(slice ?? {}).sort().join() !== sliceFields.join() ||
        typeof slice.id !== 'string' || !identifier.test(slice.id) ||
        typeof slice.workspaceIdentity !== 'string' || !/^wt2:[^\s]{1,500}$/.test(slice.workspaceIdentity) ||
        typeof slice.baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(slice.baseSha) ||
        typeof slice.brief !== 'string' || !slice.brief.trim() || slice.brief.length > 10_000 ||
        !allowsChangedPaths(project, slice.allowedPaths) || new Set(slice.allowedPaths).size !== slice.allowedPaths.length) {
      throw new Error('切片需要独立 ID、工作树 identity、完整基线 SHA、简报及项目允许路径内的范围');
    }
    return {id: slice.id, workspaceIdentity: slice.workspaceIdentity, baseSha: slice.baseSha,
      allowedPaths: [...slice.allowedPaths].sort(), brief: slice.brief.trim()};
  });
  if (slices[0].id === slices[1].id || slices[0].workspaceIdentity === slices[1].workspaceIdentity) {
    throw new Error('切片 ID 和工作树 identity 必须各自独立');
  }
  return slices.toSorted((a, b) => a.id < b.id ? -1 : 1);
}
