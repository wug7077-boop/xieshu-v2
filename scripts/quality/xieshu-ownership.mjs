// Reviewed production paths only. Examples, historical benchmark fixtures,
// test helpers and new modules stay in the inventory until separately reviewed.
export function registerSources(catalog) {
  const components = new Map(catalog.components.map(c=>[c.id,c]));
  function add(id,...files) {
    const owner = components.get(id);
    if (!owner) throw new Error('缺少源码所属组件 '+id);
    owner.paths = [...new Set([...(owner.paths ?? []),...files])];
  }
  const modules = (id,folder,names)=>add(id,...names.split(' ').map(name=>folder+'/'+name+'.mjs'));
  const control = (id,names)=>modules(id,'src/control',names);
  const domain = (id,names)=>modules(id,'src/domain',names);
  const agent = (id,names)=>modules(id,'src/agents',names);
  add('dbMain','src/control/store');
  add('imconn','src/adapters/channels');
  add('ui4328','packages/project-console/http.mjs','packages/workbench-shell/control-page.mjs');
  add('cli','bin/product-flows.mjs','.dependency-cruiser.cjs');
  modules('cli','scripts','generate-architecture-html generate-governance-overview check-static-js-ts check-lockfile-integrity check-no-test-only');
  modules('ghActions','scripts','check-gates check-code-governance run-integration run-unit-shard');
  modules('experimentTrace','src/lab','trace report kernel-scenarios');
  modules('hookUser','scripts','hook-closure benchmark-hook-cold-start');
  modules('wfV2','src/github','activities api candidate-check');
  modules('projectAdmin','src/github','project-checks project-remote');
  modules('workers','src/platform/contracts','capability-catalog orchestration');
  modules('gateDiagnostics','src/platform/contracts','delivery-gates');
  modules('containerConfig','src/platform/contracts','platform-settings');
  agent('agentProfilesPage','agent-catalog orca-model-catalog');
  agent('bus4330','communication-session');
  agent('orcaRun','issue-continuation-orca');
  agent('issueObserver','issue-observer');
  agent('hookUser','git-hook-check path-scope-extensions');
  agent('projectAdmin','project-registry');
  agent('worktrees','workspace-writer writer-claims delivery-writer-binding');
  control('bus4330','communication-access communication-drive communication-hook-runtime communication-hook communication-native-turn communication-schedule-guard communication-transcript');
  control('workers','orchestrator/adapters/managed-github orchestrator/adapters/managed-orca');
  control('workers','orchestrator/scheduler orchestrator/flows/clarification orchestrator/flows/deploy-verify orchestrator/flows/parent-multi-agent node-runtime lifecycle-drain timeout-command');
  control('investigations','clarification-evidence clarification-files clarification-hook-runtime clarification-hook clarification-inventory clarification-publication clarification-remote clarification-session investigation-approval investigation-events investigation-release investigation-wake requirement-clarification');
  control('hookUser','codex-hook-file hook-registry-read pretool-guard-hook pretool-guard-runtime session-hook-config session-hook-runtime stop-guard-hook stop-guard-runtime stop-guard-smoke');
  control('containerConfig','config-authority config-inspect config-migration config-read container-config');
  control('repoGovernance','code-governance-cache code-governance-cli code-governance document-governance repo-governance');
  control('gateDiagnostics','gate-diagnose gate-publication-evidence gate-publication-probe gate-smoke-transport gate-smoke');
  add('gateDiagnostics','src/control/gate-providers');
  control('wfV2','dual-candidate issue-admission issue-approval issue-candidate-count issue-merge-readback run-writer');
  control('orcaRun','issue-delegation-client');
  control('projectAdmin','project-admission project-gates project-git-hooks project-health project-injection project-lifecycle read-project');
  control('worktrees','worktree-inventory worktree-naming');
  domain('wfV2','author-feedback candidate-marker delivery-core initial-publication issue-card issue-task issue-worker-report merge-receipt shadow');
  domain('investigations','clarification-draft clarification-hook clarification-json-stream');
  domain('repoGovernance','code-governance document-audit document-governance');
  domain('hookUser','guard-floor path-policy pretool-guard-hook stop-guard-hook');
  domain('bus4330','communication main-agent-drive');
  domain('issueObserver','issue-observer');
  domain('workers','orchestrator-kernel');
  domain('worktrees','worktree-naming');
  domain('projectAdmin','project');
}
