import { projectCommands } from '@xieshu-v2/project-console';

export function worktreesController(config) {
  const { run, dispose } = projectCommands(config);
  return { inventory: () => run(['worktree-inventory']), dispose };
}
