import { command, orca } from './native-orca.mjs';

export { startOrcaWorker as startInvestigation, observeOrcaWorker as observeInvestigation } from './worker-dispatch.mjs';

// Orca authenticates a chat from its own process environment. Never declare another chat as the caller.
export async function currentInvestigationRun(run = command) {
  const {result} = await orca(run, ['orchestration', 'run-current', '--full']);
  const id = result.run?.id;
  if (typeof id !== 'string' || !/^run_[A-Za-z0-9_-]+$/.test(id)) throw new Error('绑定任务会话没有可核实的原生 Orca Run');
  return id;
}
