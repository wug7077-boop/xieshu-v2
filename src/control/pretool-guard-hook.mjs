import { controlRoot } from './pretool-guard-runtime.mjs';

export { controlRoot, pretoolHookOutput, readPreToolGuardCoverage, runPreToolGuardHook } from './pretool-guard-runtime.mjs';

const antigravityPretoolMatcher = '^(?:' + [
  'run_command', 'send_command_input', 'run_workflow', 'notebook_execution',
  'write_file', 'edit_file', 'write_to_file', 'replace_file_content',
  'single_replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit',
  'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'grep_search', 'find_by_name', 'list_dir',
].join('|') + ')$';

export const pretoolHookDefinition = Object.freeze({
  key: 'pretool-guard',
  antigravityKey: 'xieshu-pretool-guard',
  tag: 'xieshu-pretool-guard-hook',
  event: 'PreToolUse',
  script: 'bin/pretool-guard-hook.mjs',
  matchers: Object.freeze({
    claude: 'Bash|Read|Write|Edit|NotebookEdit',
    codex: 'Bash|apply_patch',
    antigravity: antigravityPretoolMatcher,
  }),
  agents: Object.freeze(['claude', 'codex', 'antigravity']),
  formatFallback: agent => (agent === 'antigravity' ? {decision: 'allow'} : {}),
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
