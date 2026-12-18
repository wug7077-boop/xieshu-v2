// Exact file ownership is reviewed independently from scan results.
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
  add('ui4328','packages/daemon-client/index.mjs','packages/project-console/http.mjs','packages/workbench-shell/control-page.mjs');
  add('cli','bin/product-flows.mjs','.dependency-cruiser.cjs');
  modules('cli','scripts','generate-architecture-html generate-governance-overview check-static-js-ts check-lockfile-integrity check-no-test-only retirement-checks');
  modules('ghActions','scripts','check-gates check-code-governance run-governance run-integration run-unit-shard');
  modules('experimentTrace','scripts','baseline-4449faf baseline-4449faf-hooks baseline-4449faf-intake');
  add('cli','examples/quality/python/alarms.py','examples/quality/python/decoder.py');
  modules('experimentTrace','src/lab','report kernel-scenarios');
  modules('hookUser','scripts','hook-closure benchmark-hook-cold-start');
  modules('wfV2','src/github','activities api candidate-check');
  modules('projectAdmin','src/github','project-checks project-remote');
  modules('workers','src/platform/contracts','capability-catalog orchestration');
  modules('containerConfig','src/platform/contracts','platform-settings');
  agent('agentProfilesPage','agent-catalog');
  agent('bus4330','communication-session');
  agent('orcaRun','issue-continuation-orca');
  agent('issueObserver','issue-observer');
  agent('hookUser','git-hook-check');
  agent('projectAdmin','project-registry registry-location');
  agent('worktrees','workspace-writer writer-claims');
  control('bus4330','communication-access communication-drive communication-hook-runtime communication-hook communication-native-turn communication-schedule-guard communication-transcript');
  control('workers','orchestrator/adapters/managed-github orchestrator/adapters/managed-orca');
  control('workers','orchestrator/scheduler orchestrator/flows/clarification orchestrator/flows/deploy-verify orchestrator/flows/parent-multi-agent node-runtime lifecycle-drain timeout-command');
  control('investigations','clarification-evidence clarification-files clarification-hook-runtime clarification-hook clarification-inventory clarification-publication clarification-remote clarification-session investigation-approval investigation-events investigation-release investigation-wake requirement-clarification');
  control('hookUser','codex-hook-file hook-registry-read pretool-guard-hook pretool-guard-runtime session-hook-config session-hook-runtime stop-guard-hook stop-guard-runtime stop-guard-smoke');
  control('containerConfig','config-authority config-inspect config-migration config-read container-config');
  control('repoGovernance','code-governance-cache code-governance-cli code-governance document-governance governance-flow repo-governance');
  control('gateDiagnostics','gate-diagnose gate-publication-evidence gate-publication-probe gate-smoke-transport gate-smoke');
  add('gateDiagnostics','src/control/gate-providers');
  control('wfV2','dual-candidate issue-admission issue-approval issue-merge-readback run-writer');
  control('projectAdmin','project-admission project-git-hooks project-health project-injection project-lifecycle read-project');
  control('worktrees','worktree-inventory worktree-naming');
  domain('wfV2','candidate-marker initial-publication issue-card issue-task issue-worker-report merge-receipt shadow');
  domain('investigations','clarification-draft clarification-hook clarification-json-stream');
  domain('repoGovernance','code-governance document-audit document-governance gate-plan');
  domain('hookUser','guard-floor path-policy pretool-guard-hook stop-guard-hook');
  domain('bus4330','communication main-agent-drive');
  domain('issueObserver','issue-observer');
  domain('workers','orchestrator-kernel');
  domain('worktrees','worktree-naming');
  domain('projectAdmin','project');
}

// Only reviewed, non-selectable files. A new helper still needs an owner.
export function testAssets() {
  const assets = [];
  function assign(componentId,role,...files) {
    for (const file of files) assets.push({componentId,role,file});
  }
  const fixtures = (owner,...names)=>assign(owner,'fixture',...names.map(n=>'test/fixtures/'+n+'.mjs'));
  fixtures('worktrees','legacy/agents/delegation-worktree','legacy/agents/delivery-writer-binding','legacy/control/worktree-naming');
  fixtures('orcaRun','legacy/agents/orca','legacy/control/issue-delegation-client','legacy/control/issue-delegation','legacy/domain/issue-delegation');
  fixtures('wfV2','legacy/domain/shadow','legacy/control/issue-review','legacy/control/dual-candidate','legacy/control/issue-candidate-count','legacy/domain/author-feedback');
  fixtures('projectAdmin','legacy/control/project-admission');
  fixtures('investigations','clarification-control','clarification-recover');
  fixtures('communicationPage','communication-page','structured-session');
  fixtures('containerConfig','config-archive','config-settings');
  fixtures('gateDiagnostics','gate-provider/failing-gate','gate-provider/fixture-gate');
  fixtures('hookUser','hook-db-lock','stop-latency-budget');
  fixtures('projectAdmin','project-injection');
  fixtures('qualityRemediation','quality-remediation');
  fixtures('wakegw','wake');
  fixtures('ui4328','workbench-control');
  assign('ghActions','fixture','test/integration/approved-verification-gh.cjs','test/integration/merge-gh.cjs');
  assign('wfV2','fixture','test/integration/merge-fixture.mjs','test/integration/publication-fixture.mjs');
  assign('workers','runner','test/integration/orchestrator-daemon.mjs');
  assign('cli','example','examples/quality/python/tests/test_temperature.py');
  return assets;
}
