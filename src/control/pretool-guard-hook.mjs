import { controlRoot } from './pretool-guard-runtime.mjs';

export { controlRoot, pretoolHookOutput, readPreToolGuardCoverage, runPreToolGuardHook } from './pretool-guard-runtime.mjs';

export const pretoolHookDefinition = Object.freeze({
  key: 'pretool-guard',
  tag: 'xieshu-pretool-guard-hook',
  event: 'PreToolUse',
  script: 'bin/pretool-guard-hook.mjs',
  matchers: Object.freeze({claude: 'Bash|Read|Write|Edit|NotebookEdit', codex: 'Bash|apply_patch'}),
  agents: Object.freeze(['claude', 'codex']),
  formatFallback: () => ({}),
});

export function planPretoolGuardHooks(action, targetDir, options = {}) {
  return import('./session-hook-config.mjs').then(({planSessionHooks}) => Promise.resolve(planSessionHooks(action, targetDir, {
    ...options,
    agents: options.agents ?? pretoolHookDefinition.agents,
    controlRoot: options.controlRoot ?? controlRoot,
    definition: pretoolHookDefinition,
  })));
}

export function managePretoolGuardHooks(action, targetDir, options = {}) {
  return import('./session-hook-config.mjs').then(({manageSessionHooks}) => Promise.resolve(manageSessionHooks(action, targetDir, {
    ...options,
    agents: options.agents ?? pretoolHookDefinition.agents,
    controlRoot: options.controlRoot ?? controlRoot,
    definition: pretoolHookDefinition,
  })));
}
