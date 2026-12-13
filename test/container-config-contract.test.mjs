import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acceptanceDefinition } from '../src/business/acceptance/definition.mjs';
import { openProjectStore, singlePrPathFloor, validateContainerFloor } from '../src/control/project-store.mjs';
import { sliceClaimBinding } from '../src/control/run-slices.mjs';
import { bindPathPolicy, bindWorktreeScope } from '../src/domain/path-policy.mjs';
import {
  DEFAULT_MAX_REVIEW_ROUNDS as DELIVERY_DEFAULT_MAX_REVIEW_ROUNDS,
  MAX_MAX_REVIEW_ROUNDS as DELIVERY_MAX_MAX_REVIEW_ROUNDS,
  MIN_MAX_REVIEW_ROUNDS as DELIVERY_MIN_MAX_REVIEW_ROUNDS,
} from '../src/domain/delivery-core.mjs';
import {
  CONTAINER_CONFIG_REGISTRY, CONTAINER_CONFIG_SCHEMA_VERSION, applyContainerOverridePatch,
  containerConfigContract, containerConfigField, containerConfigFields, containerConfigFieldsFor,
  parseContainerOverrides, resolveContainerConfig, validateParentChangeImpact,
} from '../src/platform/contracts/container-config.mjs';
import {
  DEFAULT_GLOBAL_CONFIG, DEFAULT_MAX_REVIEW_ROUNDS, DEFAULT_PROJECT_CONFIG,
  GLOBAL_CONFIG_PATHS, GLOBAL_CONFIG_SCHEMA_VERSION, MAX_MAX_REVIEW_ROUNDS, MIN_MAX_REVIEW_ROUNDS,
  PLATFORM_SETTING_FIELDS, PROJECT_CONFIG_PATHS, PROJECT_CONFIG_SCHEMA_VERSION,
  applyGlobalConfigPatch, applyProjectConfigPatch, globalConfigFields, parseGlobalConfig,
  parseProjectConfig, platformSettingField, projectConfigFields, resolveGlobalConfig, resolveProjectConfig,
} from '../src/platform/contracts/platform-settings.mjs';

const v1 = {schemaVersion: 1};
const workflowDeny = '.github/workflows/';
const writerNodes = ['block-direct-push', 'delivery-verification', 'path-policy', 'pretool-r1-r4'];
const error = code => ({status: 422, code});
const violation = error('guard-floor-violation');
const invalidContainer = error('invalid-container-config');
const unsupported = error('unsupported-config-version');

test('v1 global and project settings report each explicit or default value', () => {
  assert.deepEqual([GLOBAL_CONFIG_SCHEMA_VERSION, PROJECT_CONFIG_SCHEMA_VERSION, CONTAINER_CONFIG_SCHEMA_VERSION], [1, 1, 1]);
  const global = resolveGlobalConfig({...v1, interaction: {operatorChannel: 'main-agent'}});
  assert.deepEqual(global, {
    values: {orca: {worktreeDisplayName: true}, interaction: {operatorChannel: 'parallel'}},
    sources: {'orca.worktreeDisplayName': 'default', 'interaction.operatorChannel': 'explicit'},
  });
  assert.deepEqual(resolveGlobalConfig().values, DEFAULT_GLOBAL_CONFIG);
  assert.equal(DEFAULT_GLOBAL_CONFIG.interaction.operatorChannel, 'parallel');
  const project = resolveProjectConfig({...v1, guards: {stop: {enabled: false}}, review: {dispatchEnabled: true}});
  assert.deepEqual(project.values, {
    clarification: {enabled: false}, guards: {stop: {enabled: false}}, gitHooks: {installationRequested: true},
    admission: {requireApprovedRevision: false}, candidates: {dualCandidate: false}, review: {dispatchEnabled: true, maxReviewRounds: 3},
  });
  assert.deepEqual(project.sources, {
    'clarification.enabled': 'default', 'guards.stop.enabled': 'explicit', 'gitHooks.installationRequested': 'default',
    'admission.requireApprovedRevision': 'default', 'candidates.dualCandidate': 'default', 'review.dispatchEnabled': 'explicit',
    'review.maxReviewRounds': 'default',
  });
  assert.deepEqual(resolveProjectConfig(v1).values, DEFAULT_PROJECT_CONFIG);
  assert.equal(DEFAULT_PROJECT_CONFIG.guards.stop.enabled, true);
});

const documents = [
  ['global', parseGlobalConfig, applyGlobalConfigPatch, 'orca.worktreeDisplayName', 'orca',
    {orca: {worktreeDisplayName: false}}, {orca: {worktreeDisplayName: true}}],
  ['project', parseProjectConfig, applyProjectConfigPatch, 'guards.stop.enabled', 'guards.stop',
    {guards: {stop: {enabled: false}}}, {guards: {stop: {enabled: true}}}],
  ['container', document => parseContainerOverrides('single-pr', document),
    (current, patch) => applyContainerOverridePatch('single-pr', current, patch),
    'gitHooks.installationRequested', 'gitHooks', {gitHooks: {installationRequested: false}}, {gitHooks: {installationRequested: true}}],
];

for (const [layer, parse, patch, path, section, fields, explicitDefault] of documents) {
  const invalid = error(`invalid-${layer}-config`);
  test(`${layer} preserves explicit false and uses unset to restore inheritance`, () => {
    const document = {...v1, ...fields};
    const first = patch(undefined, {set: fields});
    assert.deepEqual(first, {document, changed: true});
    assert.deepEqual(parse(document), document);
    assert.deepEqual(patch(document, {set: {[path]: false}}), {document, changed: false});
    assert.deepEqual(patch(document, {unset: [path]}), {document: v1, changed: true});
    assert.deepEqual(patch(document, {unset: [section]}), {document: v1, changed: true});
    assert.deepEqual(patch(undefined, {unset: [path]}), {document: v1, changed: false});
    assert.deepEqual(patch(v1, {}), {document: v1, changed: false});
    assert.deepEqual(patch(v1, {set: explicitDefault}), {document: {...v1, ...explicitDefault}, changed: true});
    assert.deepEqual(first.document, {...v1, ...fields});
  });

  test(`${layer} rejects malformed documents and patches with structured errors`, () => {
    for (const value of [null, undefined, [], new Date(), Object.create(v1), {}, {...v1, [path]: false},
      {...v1, [Symbol('field')]: true}, JSON.parse('{"schemaVersion":1,"__proto__":{}}')]) {
      assert.throws(() => parse(value), invalid);
    }
    const accessor = Object.defineProperty({...v1}, section.split('.')[0], {
      enumerable: true, get: () => assert.fail('configuration invoked an accessor'),
    });
    assert.throws(() => parse(accessor), invalid);
    assert.deepEqual(parse(Object.assign(Object.create(null), v1)), v1);
    for (const version of [0, 2, '1', undefined, null]) {
      const later = {schemaVersion: version};
      assert.throws(() => parse(later), unsupported);
      assert.throws(() => patch(later, {}), unsupported);
    }
    for (const input of [null, [], {set: null}, {set: undefined}, {unset: section}, {unset: [null]},
      {unset: [section + '.unknown']}, {unset: ['schemaVersion']}, {set: {schemaVersion: 1}},
      {set: {[path]: 'false'}}, {set: {[path]: undefined}}, {set: {[path]: null}}, {set: {[path]: 0}},
      {set: {[path]: false, ...fields}}, {set: fields, unset: [path]},
      {set: {[path]: false}, unset: [section]}, {replace: fields}]) {
      assert.throws(() => patch(v1, input), invalid);
    }
  });
}

test('settings reject cross-layer fields and misplaced writer, review and delivery options', () => {
  const globalInvalid = [{interaction: {operatorChannel: 'cli'}}, {orca: {worktreeDisplayName: 'true'}},
    {clarification: {enabled: false}}, {guardFloor: {}}, {orca: []}];
  for (const fields of globalInvalid) {
    assert.throws(() => parseGlobalConfig({...v1, ...fields}), error('invalid-global-config'));
  }
  const projectInvalid = [{guards: {pretool: {enabled: false}}}, {guards: {'pretool-r1-r4': false}},
    {guards: {stop: {enabled: 0}}}, {guards: {stop: []}}, {clarification: {enabled: 'true'}},
    {review: {agent: 'codex'}}, {review: {model: 'example'}}, {deliveryVerification: false},
    {guardFloor: {}}, {orca: {worktreeDisplayName: true}}, {interaction: {operatorChannel: 'workbench'}}];
  for (const fields of projectInvalid) {
    assert.throws(() => parseProjectConfig({...v1, ...fields}), error('invalid-project-config'));
  }
});

test('a patch can set and unset independent fields while keeping other explicit fields', () => {
  const current = {...v1, admission: {requireApprovedRevision: true}, review: {dispatchEnabled: false}};
  const result = applyProjectConfigPatch(current, {set: {'guards.stop.enabled': false}, unset: ['review']});
  assert.deepEqual(result, {changed: true, document: {
    ...v1, admission: {requireApprovedRevision: true}, guards: {stop: {enabled: false}},
  }});
  assert.deepEqual(current, {...v1, admission: {requireApprovedRevision: true}, review: {dispatchEnabled: false}});
});

test('explicit empty set sections overlap an unset of the same, ancestor or descendant path', () => {
  const current = {...v1, guards: {stop: {enabled: false}}};
  const invalid = error('invalid-project-config');
  for (const set of [{'guards.stop': {}}, {guards: {stop: {}}}]) {
    for (const path of ['guards', 'guards.stop', 'guards.stop.enabled']) {
      assert.throws(() => applyProjectConfigPatch(current, {set, unset: [path]}), invalid);
    }
  }
  assert.deepEqual(applyProjectConfigPatch(current, {set: {guards: {}}}), {document: current, changed: false});
  assert.deepEqual(applyProjectConfigPatch(current, {set: {}, unset: ['guards.stop']}), {document: v1, changed: true});
});

const singlePrFields = {
  admission: {requireApprovedRevision: true}, candidates: {dualCandidate: false}, review: {dispatchEnabled: false},
};
const singlePrOnly = Object.entries(singlePrFields).map(([name, fields]) => ({[name]: fields}));
const hookSetting = {gitHooks: {installationRequested: false}};
const crossLayer = [{orca: {worktreeDisplayName: false}}, {interaction: {operatorChannel: 'main-agent'}},
  {clarification: {enabled: true}}, {guards: {stop: {enabled: false}}}, {pretool: false}, {deliveryVerification: false}];

test('v1 validates overrides against the business type and keeps unknown types opaque to read-side lookup', () => {
  for (const [businessType, valid, invalid] of [
    ['single-pr', {...singlePrFields, ...hookSetting}, [{review: {model: 'example'}}]],
    ['acceptance', {guardFloor: {nodes: {'read-only-workspace': true}}}, [...singlePrOnly, hookSetting]],
    ['standalone-task', hookSetting, singlePrOnly],
  ]) {
    const document = {...v1, ...valid};
    assert.deepEqual(parseContainerOverrides(businessType, document), document);
    assert.deepEqual(applyContainerOverridePatch(businessType, undefined, {set: valid}), {document, changed: true});
    for (const fields of [...invalid, ...crossLayer]) {
      assert.throws(() => parseContainerOverrides(businessType, {...v1, ...fields}), invalidContainer);
      assert.throws(() => applyContainerOverridePatch(businessType, v1, {set: fields}), invalidContainer);
      const unset = Object.entries(fields).map(([group, value]) => typeof value === 'object'
        ? `${group}.${Object.keys(value)[0]}` : group);
      assert.throws(() => applyContainerOverridePatch(businessType, v1, {unset}), invalidContainer);
    }
  }
  for (const businessType of [undefined, 'task', 'custom', 'single-pr-default', 'constructor', '__proto__']) {
    assert.equal(containerConfigContract(businessType), undefined);
    assert.throws(() => parseContainerOverrides(businessType, v1), invalidContainer);
    assert.throws(() => applyContainerOverridePatch(businessType, undefined, {}), invalidContainer);
    assert.throws(() => resolveContainerConfig({businessType}), invalidContainer);
  }
});

test('floor overrides canonicalize unordered sets, keep an empty explicit floor and reject malformed shapes', () => {
  const stored = {...v1, guardFloor: {nodes: {beta: true, alpha: true}, deny: ['private/', workflowDeny, 'private/'],
    allow: ['docs/b', 'docs/a', 'docs/b']}};
  const saved = {...v1, guardFloor: {deny: [workflowDeny, 'private/'], allow: ['docs/a', 'docs/b'], nodes: {alpha: true, beta: true}}};
  const set = {guardFloor: {...saved.guardFloor, deny: ['private/', workflowDeny]}};
  assert.deepEqual(parseContainerOverrides('single-pr', stored), saved);
  assert.deepEqual(applyContainerOverridePatch('single-pr', stored, {set}), {document: saved, changed: false});
  assert.deepEqual(applyContainerOverridePatch('single-pr', v1, {set: {guardFloor: {}}}), {
    document: {...v1, guardFloor: {}}, changed: true,
  });
  assert.deepEqual(applyContainerOverridePatch('single-pr', saved, {unset: ['guardFloor']}), {document: v1, changed: true});
  const accessor = Object.defineProperty(['docs/a'], 0, {get: () => assert.fail('path array invoked an accessor')});
  for (const guardFloor of [undefined, null, [], new Date(), {extra: true}, {allow: []}, {allow: ['']},
    {allow: [false]}, {allow: accessor}, {deny: new Array(1)}, {deny: null}, {deny: undefined}, {deny: 'private/'},
    {nodes: []}, {nodes: undefined}, {nodes: {extra: 'false'}}]) {
    assert.throws(() => parseContainerOverrides('single-pr', {...v1, guardFloor}), violation);
  }
});

test('floor allow entries accept exact paths and directory prefixes supported by worktree binding', () => {
  const businessType = 'single-pr';
  const bind = floor => bindWorktreeScope('fixture/contract', 'task', undefined, floor);
  for (const path of ['../outside', '/outside', 'dir/../file', 'dir//', '.Git/config', '.github/workflows/ci.yml', ' docs/a ']) {
    const guardFloor = {allow: [path]};
    const overrides = {...v1, guardFloor};
    assert.throws(() => bind(guardFloor));
    assert.throws(() => parseContainerOverrides(businessType, overrides), violation);
    assert.throws(() => applyContainerOverridePatch(businessType, v1, {set: {guardFloor}}), violation);
    const layers = [{overrides}, {declared: {guardFloor}}, {platformFloor: guardFloor}];
    if (path === path.trim()) layers.push({projectPathAllowlist: {enabled: true, paths: [path]}});
    for (const {declared, overrides: childOverrides, ...parents} of layers) {
      const child = {containerId: 'child', businessType, declared, overrides: childOverrides};
      assert.throws(() => resolveContainerConfig({...child, ...parents}), violation);
      const conflicts = validateParentChangeImpact({...parents, containers: [child]});
      assert.deepEqual(conflicts.map(({containerId, code}) => [containerId, code]), [['child', violation.code]]);
    }
  }
  const declared = {guardFloor: {allow: ['docs/b', 'docs/a', 'docs/a'], deny: [workflowDeny, 'private/']}};
  const {effectivePathFloor} = resolveContainerConfig({businessType, declared});
  assert.deepEqual(bind(effectivePathFloor).allowlist, ['docs/a', 'docs/b']);
  const prefixFloor = {allow: ['docs/api/']};
  const prefixOverrides = {...v1, guardFloor: prefixFloor};
  assert.deepEqual(parseContainerOverrides(businessType, prefixOverrides).guardFloor, prefixFloor);
  const prefixConfig = resolveContainerConfig({businessType,
    platformFloor: {allow: ['docs/']}, projectPathAllowlist: {enabled: true, paths: ['docs/api/', 'src/']},
    declared: {guardFloor: prefixFloor}, overrides: {...v1, guardFloor: {allow: ['docs/api/test/']}}});
  assert.deepEqual(bind(prefixConfig.effectivePathFloor).allowlist, ['docs/api/test/']);
  const invalidDeny = {...v1, guardFloor: {deny: ['../outside/']}};
  assert.throws(() => parseContainerOverrides(businessType, invalidDeny), violation);
  assert.throws(() => resolveContainerConfig({businessType, declared: {guardFloor: {}},
    projectPathPolicy: {rules: [{path: '../outside/'}]}}), violation);
});

test('stored project allowlists use worktree binding normalization with or without a container floor', () => {
  const repository = 'fixture/contract';
  const paths = [' docs/a ', 'docs/a'];
  const projectPathAllowlist = {enabled: true, paths};
  const project = {profile: {repository, workflow: 'ci.yml', job: 'checks', allowedPaths: paths},
    pathAllowlist: projectPathAllowlist};
  const bind = floor => bindPathPolicy(repository, 'task', {rules: [], exceptions: [], floor}, {mode: 'strict', paths});
  for (const declared of [{}, {guardFloor: {}}]) {
    const store = {projectIdentity: () => ({projectId: 'fixture'}), container: () => ({config: declared}),
    containerConfigOverride: () => ({document: v1}), projectConfig: () => ({document: v1})};
    const legacyFloor = singlePrPathFloor(store, project);
    assert.deepEqual(bind(legacyFloor).allowlist, ['docs/a']);

    const child = {containerId: 'single-pr-default', businessType: 'single-pr', declared};
    const result = resolveContainerConfig({...child, projectPathAllowlist});
    assert.deepEqual(result.guardFloor.effective.allow, legacyFloor?.allow ?? ['docs/a']);
    assert.deepEqual(result.effectivePathFloor, legacyFloor);
    assert.deepEqual(bind(result.effectivePathFloor).allowlist, ['docs/a']);
    assert.deepEqual(validateParentChangeImpact({containers: [child], projectPathAllowlist}), []);
  }
  assert.deepEqual(paths, [' docs/a ', 'docs/a']);
});

test('legacy declarations accept redundant padded aliases without granting undeclared paths', () => {
  const repository = 'fixture/contract';
  const paths = [' docs/a ', 'docs/a'];
  const declared = {guardFloor: {allow: paths}};
  const projectPathAllowlist = {enabled: false, paths: []};
  const project = {profile: {repository, workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a'], ...declared},
    pathAllowlist: projectPathAllowlist};
  const store = {projectIdentity: () => ({projectId: 'fixture'}), container: () => ({config: declared}),
    containerConfigOverride: () => ({document: v1}), projectConfig: () => ({document: v1})};
  const bind = floor => bindPathPolicy(repository, 'task', {rules: [], exceptions: [], floor}, {mode: 'open'});
  const legacyFloor = singlePrPathFloor(store, project);
  assert.deepEqual(legacyFloor.allow, paths);
  assert.deepEqual(bind(legacyFloor).allowlist, ['docs/a']);

  const businessType = 'single-pr';
  const child = {containerId: 'single-pr-default', businessType, declared};
  const result = resolveContainerConfig({...child, projectPathAllowlist});
  assert.deepEqual(result.effectivePathFloor, legacyFloor);
  assert.deepEqual(bind(result.effectivePathFloor).allowlist, ['docs/a']);
  assert.deepEqual(validateParentChangeImpact({containers: [child], projectPathAllowlist}), []);
  assert.deepEqual(declared.guardFloor.allow, [' docs/a ', 'docs/a']);

  assert.throws(() => resolveContainerConfig({...child, declared: {guardFloor: {allow: [' docs/b ']}}}), violation);
  assert.throws(() => resolveContainerConfig({...child, projectPathAllowlist: {enabled: true, paths: ['docs/b']}}), violation);
});

test('a legacy floor can bind through each slice without binding the whole floor', async () => {
  const repository = 'fixture/contract';
  const workflowId = 'fixture-task';
  const declared = {guardFloor: {allow: [' docs/a ', 'docs/b', 'docs/c']}};
  const projectPathAllowlist = {enabled: false, paths: []};
  const project = {profile: {repository, workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/b', 'docs/c'], ...declared},
    pathAllowlist: projectPathAllowlist};
  const store = {projectIdentity: () => ({projectId: 'fixture'}), container: () => ({config: declared}),
    containerConfigOverride: () => ({document: v1}), projectConfig: () => ({document: v1})};
  const legacyFloor = singlePrPathFloor(store, project);
  assert.throws(() => bindWorktreeScope(repository, workflowId, undefined, legacyFloor), violation);
  const slicePaths = [['docs/b'], ['docs/c']];
  const bindSlices = floor => Promise.all(slicePaths.map((paths, i) =>
    sliceClaimBinding({repository, workflowId}, {id: `slice-${i}`}, paths, floor)));
  assert.deepEqual((await bindSlices(legacyFloor)).map(binding => binding.pathPolicy.allowlist), slicePaths);

  const child = {containerId: 'single-pr-default', businessType: 'single-pr', declared};
  const {effectivePathFloor} = resolveContainerConfig({...child, projectPathAllowlist});
  assert.deepEqual(effectivePathFloor, legacyFloor);
  assert.deepEqual(await bindSlices(effectivePathFloor), await bindSlices(legacyFloor));
  const projectPathPolicy = {rules: [{id: 'project.private', path: 'private/'}]};
  assert.deepEqual(validateParentChangeImpact({containers: [child], projectPathAllowlist, projectPathPolicy}), []);
  assert.throws(() => resolveContainerConfig({...child, projectPathPolicy: {rules: [{id: 'project.docs', path: 'docs/'}]}}), violation);
});

test('a bindable stored override preserves raw members across migration and parent edits', () => {
  const repository = 'fixture/contract';
  const businessType = 'single-pr';
  const oldConfig = {guardFloor: {allow: [' docs/a ', 'docs/a']}};
  const project = {profile: {repository, workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a']}};
  const store = {projectIdentity: () => ({projectId: 'fixture'}), container: () => ({config: oldConfig}),
    containerConfigOverride: () => ({document: v1}), projectConfig: () => ({document: v1})};
  const legacyFloor = singlePrPathFloor(store, project);
  const bind = floor => bindWorktreeScope(repository, 'task', undefined, floor);
  assert.deepEqual(bind(legacyFloor).allowlist, ['docs/a']);

  const overrides = {...v1, ...oldConfig};
  assert.deepEqual(parseContainerOverrides(businessType, overrides), overrides);
  assert.deepEqual(applyContainerOverridePatch(businessType, v1, {set: oldConfig}), {document: overrides, changed: true});
  const child = {containerId: 'single-pr-default', businessType, overrides};
  const {effectivePathFloor} = resolveContainerConfig(child);
  assert.deepEqual(effectivePathFloor, legacyFloor);
  assert.deepEqual(bind(effectivePathFloor), bind(legacyFloor));

  const before = {enabled: true, paths: oldConfig.guardFloor.allow};
  const after = {enabled: true, paths: ['docs/a']};
  assert.throws(() => singlePrPathFloor(store, {...project, pathAllowlist: after}), violation);
  assert.deepEqual(validateParentChangeImpact({containers: [child], projectPathAllowlist: before}), []);
  assert.deepEqual(validateParentChangeImpact({containers: [child], projectPathAllowlist: after})
    .map(({containerId, code}) => [containerId, code]), [[child.containerId, violation.code]]);
});

test('legacy floor layers compare raw membership before checking the final bound whitelist', async t => {
  const repository = 'fixture/contract';
  const bind = (floor, paths) => bindPathPolicy(repository, 'task', {rules: [], exceptions: [], floor},
    paths ? {mode: 'strict', paths} : {mode: 'open'});
  const projectFor = (declared, pathAllowlist) => ({
    profile: {repository, workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a', 'docs/b'], ...declared},
    pathAllowlist,
  });
  const child = {containerId: 'single-pr-default', businessType: 'single-pr'};

  await t.test('an override can remove a legacy path before final binding validation', () => {
    const overrides = {...v1, guardFloor: {allow: ['docs/b']}};
    const projectPathAllowlist = {enabled: false, paths: []};
    for (const path of [' docs/a ', '../outside']) {
      const declared = {guardFloor: {allow: [path, 'docs/b']}};
      const {mandatoryNodes, ...legacyFloor} = validateContainerFloor(projectFor(declared, projectPathAllowlist), overrides, true);
      assert.deepEqual(bind(legacyFloor).allowlist, ['docs/b']);

      const input = {...child, declared, overrides};
      const {effectivePathFloor} = resolveContainerConfig({...input, projectPathAllowlist});
      assert.deepEqual(effectivePathFloor, legacyFloor);
      assert.deepEqual(bind(effectivePathFloor).allowlist, ['docs/b']);
      assert.deepEqual(validateParentChangeImpact({containers: [input], projectPathAllowlist}), []);
    }
  });

  await t.test('a parent edit cannot remove a raw allow entry referenced by the declaration', () => {
    const paths = [' docs/a ', 'docs/a'];
    const declared = {guardFloor: {allow: paths}};
    const before = {enabled: true, paths};
    const after = {enabled: true, paths: ['docs/a']};
    const {mandatoryNodes, ...legacyFloor} = validateContainerFloor(projectFor(declared, before), declared, true);
    assert.deepEqual(bind(legacyFloor, before.paths).allowlist, ['docs/a']);
    assert.throws(() => validateContainerFloor(projectFor(declared, after), declared, true), violation);

    const containers = [{...child, declared}];
    assert.deepEqual(validateParentChangeImpact({containers, projectPathAllowlist: before}), []);
    const conflicts = validateParentChangeImpact({containers, projectPathAllowlist: after});
    assert.deepEqual(conflicts.map(({containerId, code}) => [containerId, code]), [[child.containerId, violation.code]]);
    assert.deepEqual(declared.guardFloor.allow, [' docs/a ', 'docs/a']);
  });
});

test('a legacy project list rejected by ordinary binding does not create a container floor', async t => {
  const repository = 'fixture/contract';
  const containerId = 'single-pr-default';
  const paths = [' .github/workflows/ci.yml', 'docs/b'];
  const projectPathAllowlist = {enabled: true, paths};
  const project = {profile: {repository, workflow: 'ci.yml', job: 'checks', allowedPaths: paths},
    pathAllowlist: projectPathAllowlist};
  const root = await mkdtemp(join(tmpdir(), 'xieshu-no-container-floor-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const filename = join(root, 'registry.sqlite');
  const store = openProjectStore(filename);
  try {
    store.put(project);
    const legacyFloor = singlePrPathFloor(store, store.get(repository));
    assert.equal(legacyFloor, undefined);
    assert.throws(() => bindPathPolicy(repository, 'task', {rules: [], exceptions: [], floor: legacyFloor},
      {mode: 'strict', paths}), /路径白名单含无效路径/);
    assert.equal(bindWorktreeScope(repository, 'governance', undefined, legacyFloor).mode, 'open');

    const slice = floor => sliceClaimBinding({repository, workflowId: 'task'}, {id: 'A'}, ['docs/b'], floor, filename);
    const {projectId} = store.projectIdentity(repository);
    const setHook = enabled => store.putContainerConfigOverride(projectId, containerId,
      {set: {'gitHooks.installationRequested': enabled}},
      {expectedRevision: store.containerConfigOverride(projectId, containerId).revision});
    setHook(true);
    const legacyBinding = await slice(legacyFloor);
    assert.deepEqual(legacyBinding.pathPolicy.allowlist, ['docs/b']);

    const child = {containerId, businessType: 'single-pr'};
    const result = resolveContainerConfig({...child, projectPathAllowlist});
    assert.equal(result.effectivePathFloor, undefined);
    assert.deepEqual(result.guardFloor.effective, {deny: [workflowDeny], allow: paths});
    assert.deepEqual(await slice(result.effectivePathFloor), legacyBinding);
    setHook(false);
    assert.equal(await slice(result.effectivePathFloor), undefined);
    assert.deepEqual(validateParentChangeImpact({containers: [child], projectPathAllowlist}), []);
  } finally { store.close(); }
});

test('raw project allowlist diagnostics still check platform allow intersections', () => {
  const paths = [' .github/workflows/ci.yml', 'docs/b'];
  const projectPathAllowlist = {enabled: true, paths};
  const child = {containerId: 'single-pr-default', businessType: 'single-pr'};
  const resolve = platformFloor => resolveContainerConfig({...child, projectPathAllowlist, platformFloor});
  const impact = platformFloor => validateParentChangeImpact({containers: [child], projectPathAllowlist, platformFloor});

  const disjoint = {allow: ['docs/a']};
  assert.throws(() => resolve(disjoint), violation);
  assert.deepEqual(impact(disjoint).map(({containerId, code}) => [containerId, code]), [[child.containerId, violation.code]]);

  const overlapping = {allow: ['docs/a', 'docs/b']};
  assert.deepEqual(resolve(overlapping).guardFloor.effective, {deny: [workflowDeny], allow: ['docs/b']});
  assert.equal(resolve(overlapping).effectivePathFloor, undefined);
  assert.deepEqual(impact(overlapping), []);
  assert.deepEqual(resolve(undefined).guardFloor.effective.allow, paths);
  assert.equal(resolve(undefined).effectivePathFloor, undefined);
  assert.deepEqual(impact(undefined), []);
  assert.deepEqual(projectPathAllowlist.paths, [' .github/workflows/ci.yml', 'docs/b']);
});

test('raw project allowlist diagnostics still check deny-only platform floors', () => {
  const paths = [' .github/workflows/ci.yml', 'docs/b'];
  const projectPathAllowlist = {enabled: true, paths};
  const child = {containerId: 'single-pr-default', businessType: 'single-pr'};
  for (const deny of [paths, [' .github/workflows/', 'docs/']]) {
    const proposed = {projectPathAllowlist, platformFloor: {deny}};
    assert.throws(() => resolveContainerConfig({...child, ...proposed}), violation);
    assert.deepEqual(validateParentChangeImpact({containers: [child], ...proposed}).map(({containerId, code}) =>
      [containerId, code]), [[child.containerId, violation.code]]);
  }

  const partial = {projectPathAllowlist, platformFloor: {deny: [' .github/workflows/']}};
  const diagnostic = resolveContainerConfig({...child, ...partial});
  assert.equal(diagnostic.effectivePathFloor, undefined);
  assert.deepEqual(diagnostic.guardFloor.effective, {deny: [' .github/workflows/', workflowDeny], allow: paths});
  assert.deepEqual(validateParentChangeImpact({containers: [child], ...partial}), []);
});

test('a narrowed legacy floor can bind without parsing project paths outside that floor', () => {
  const repository = 'fixture/contract';
  const paths = [' .github/workflows/ci.yml', 'docs/b'];
  const declared = {guardFloor: {allow: ['docs/b']}};
  const projectPathAllowlist = {enabled: true, paths};
  const project = {profile: {repository, workflow: 'ci.yml', job: 'checks', allowedPaths: paths, ...declared},
    pathAllowlist: projectPathAllowlist};
  const store = {projectIdentity: () => ({projectId: 'fixture'}), container: () => ({config: declared}),
    containerConfigOverride: () => ({document: v1}), projectConfig: () => ({document: v1})};
  const legacyFloor = singlePrPathFloor(store, project);
  const {mandatoryNodes, ...validated} = validateContainerFloor(project, declared, true);
  assert.deepEqual(legacyFloor, {deny: [workflowDeny], allow: ['docs/b']});
  assert.deepEqual(validated, legacyFloor);
  const bindGovernance = floor => bindWorktreeScope(repository, 'governance', undefined, floor);
  assert.deepEqual(bindGovernance(legacyFloor).allowlist, ['docs/b']);
  assert.throws(() => bindPathPolicy(repository, 'task', {rules: [], exceptions: [], floor: legacyFloor},
    {mode: 'strict', paths}), /路径白名单含无效路径/);

  const child = {containerId: 'single-pr-default', businessType: 'single-pr', declared};
  const {effectivePathFloor} = resolveContainerConfig({...child, projectPathAllowlist});
  assert.deepEqual(effectivePathFloor, legacyFloor);
  assert.deepEqual(bindGovernance(effectivePathFloor).allowlist, ['docs/b']);
  const inheritsProject = {...child, containerId: 'inherits-project', declared: {guardFloor: {}}};
  const conflicts = validateParentChangeImpact({containers: [child, inheritsProject], projectPathAllowlist});
  assert.deepEqual(conflicts.map(({containerId, code}) => [containerId, code]), [['inherits-project', violation.code]]);
  assert.deepEqual(paths, [' .github/workflows/ci.yml', 'docs/b']);
});

test('container values distinguish explicit overrides, explicit project values and business defaults', () => {
  const projectConfig = {...v1, guards: {stop: {enabled: false}}, candidates: {dualCandidate: true},
    gitHooks: {installationRequested: false}, review: {dispatchEnabled: true, maxReviewRounds: 1}};
  const overrides = {...v1, candidates: {dualCandidate: false}, gitHooks: {installationRequested: true}, review: {maxReviewRounds: 20}};
  const input = {businessType: 'single-pr', projectConfig};
  const configured = resolveContainerConfig({...input, overrides});
  assert.deepEqual(configured.values, {
    admission: {requireApprovedRevision: false}, candidates: {dualCandidate: false},
    review: {dispatchEnabled: true, maxReviewRounds: 20}, gitHooks: {installationRequested: true},
  });
  assert.deepEqual(configured.sources, {'admission.requireApprovedRevision': 'default', 'candidates.dualCandidate': 'container',
    'review.dispatchEnabled': 'project', 'review.maxReviewRounds': 'container', 'gitHooks.installationRequested': 'container'});
  assert.ok(configured.capabilities.includes('pr-merge'));

  const {document} = applyContainerOverridePatch('single-pr', overrides, {unset: ['candidates.dualCandidate', 'gitHooks', 'review.maxReviewRounds']});
  assert.deepEqual(document, v1);
  const inherited = resolveContainerConfig({...input, overrides: document});
  assert.equal(inherited.values.candidates.dualCandidate, true);
  assert.equal(inherited.sources['candidates.dualCandidate'], 'project');
  assert.equal(inherited.values.review.maxReviewRounds, 1);
  assert.equal(inherited.sources['review.maxReviewRounds'], 'project');
  assert.equal(inherited.values.gitHooks.installationRequested, false);
  assert.equal(inherited.sources['gitHooks.installationRequested'], 'project');
  assert.equal(inherited.effectivePathFloor, undefined);

  const standalone = resolveContainerConfig({businessType: 'standalone-task', projectConfig});
  assert.deepEqual(standalone.values, hookSetting);
  assert.deepEqual(standalone.sources, {'gitHooks.installationRequested': 'project'});
  assert.deepEqual(standalone.guardFloor.mandatoryNodes, writerNodes);
  assert.deepEqual(standalone.capabilities, ['communication-thread', 'code-write', 'writer-claim']);
  const acceptance = resolveContainerConfig({businessType: 'acceptance', projectConfig});
  assert.deepEqual(acceptance.values, {});
  assert.deepEqual(acceptance.sources, {});
  assert.deepEqual(acceptance.capabilities, acceptanceDefinition.capabilities);
  assert.deepEqual(acceptance.guardFloor.mandatoryNodes, ['read-only-workspace']);
  assert.equal(acceptance.effectivePathFloor, undefined);
});

test('max review rounds accepts only safe integers within the issue review bounds', () => {
  for (const maxReviewRounds of [0, 21, 1.5, '3', false]) {
    const document = {...v1, review: {maxReviewRounds}};
    assert.throws(() => parseProjectConfig(document), error('invalid-project-config'));
    assert.throws(() => parseContainerOverrides('single-pr', document), invalidContainer);
  }
  assert.throws(() => parseContainerOverrides('standalone-task', {...v1, review: {maxReviewRounds: 3}}), invalidContainer);
});

const projectPathPolicy = {rules: [{id: 'project.private', path: 'private/'}], exceptions: []};
const projectPathAllowlist = {enabled: true, paths: ['docs/b', 'docs/c', 'docs/a']};
const platformFloor = {deny: ['platform/'], allow: ['docs/b', 'docs/a'], nodes: {'platform-node': true}};
const baseDeny = [workflowDeny, 'platform/', 'private/'];
const base = {businessType: 'single-pr', projectPathPolicy, projectPathAllowlist, platformFloor};
const declared = {guardFloor: {deny: [...baseDeny, 'declared/'], allow: ['docs/a', 'docs/b'], nodes: {'declared-node': true}}};
const overrideFloor = {deny: [...declared.guardFloor.deny, 'overrides/'], allow: ['docs/b'], nodes: {'override-node': true}};

test('four layers retain platform and project constraints and preserve floor provenance', () => {
  const result = resolveContainerConfig({...base, declared, overrides: {...v1, guardFloor: overrideFloor}});
  const effective = {deny: [workflowDeny, 'declared/', 'overrides/', 'platform/', 'private/'], allow: ['docs/b']};
  assert.deepEqual(result.effectivePathFloor, effective);
  assert.deepEqual(result.guardFloor, {
    mandatoryNodes: [...writerNodes, 'platform-node', 'declared-node', 'override-node'].sort(),
    declared: {...declared.guardFloor, deny: [...declared.guardFloor.deny].sort()},
    overrides: {...overrideFloor, deny: [...overrideFloor.deny].sort()},
    effective,
  });
  const noFloor = resolveContainerConfig({...base, projectPathAllowlist: {enabled: false, paths: ['other']}});
  assert.equal(noFloor.effectivePathFloor, undefined);
  assert.deepEqual(noFloor.guardFloor.effective, {deny: baseDeny, allow: ['docs/a', 'docs/b']});
});

test('floor composition rejects weakened restrictions and empty intersections at each layer', () => {
  for (const changes of [
    {platformFloor: {...platformFloor, allow: ['other']}},
    {declared: {guardFloor: {}}, projectPathPolicy: {rules: [{path: 'docs/'}]},
      projectPathAllowlist: {enabled: true, paths: ['docs/a']}},
    {projectPathAllowlist: {enabled: true, paths: []}},
    {projectPathAllowlist: {enabled: true}},
    {declared: {guardFloor: {deny: ['private/']}}},
    {declared: {guardFloor: {allow: ['docs/c']}}},
    {declared: {guardFloor: {nodes: {'platform-node': false}}}},
    {declared, overrides: {...v1, guardFloor: {deny: baseDeny}}},
    {declared: {guardFloor: {allow: ['docs/b']}}, overrides: {...v1, guardFloor: {allow: ['docs/b', 'docs/a']}}},
    {declared, overrides: {...v1, guardFloor: {deny: [...declared.guardFloor.deny, 'docs/']}}},
    {declared, overrides: {...v1, guardFloor: {nodes: {'declared-node': false}}}},
  ]) {
    assert.throws(() => resolveContainerConfig({...base, ...changes}), violation, JSON.stringify(changes));
  }
});

test('every writer node and the acceptance read-only node remain mandatory for their respective roles', () => {
  for (const [businessType, nodes] of [['single-pr', writerNodes], ['standalone-task', writerNodes],
    ['acceptance', ['read-only-workspace']]]) {
    for (const node of nodes) {
      const guardFloor = {nodes: {[node]: false}};
      assert.throws(() => parseContainerOverrides(businessType, {...v1, guardFloor}), violation);
      assert.throws(() => resolveContainerConfig({businessType, declared: {guardFloor}}), violation);
      assert.throws(() => resolveContainerConfig({businessType, platformFloor: guardFloor}), violation);
    }
  }
  for (const node of writerNodes) {
    for (const enabled of [true, false]) {
      const guardFloor = {nodes: {[node]: enabled}};
      assert.throws(() => parseContainerOverrides('acceptance', {...v1, guardFloor}), violation);
      assert.throws(() => resolveContainerConfig({businessType: 'acceptance', declared: {guardFloor}}), violation);
    }
  }
});

test('single-PR path floors match the legacy contract with either layer present and with no floor', async t => {
  const legacyDeclared = {deny: [workflowDeny, 'private/', 'declared/'], allow: ['docs/a', 'docs/b']};
  const legacyOverride = {deny: [...legacyDeclared.deny, 'overrides/'], allow: ['docs/b']};
  for (const [name, declaredFloor, storedFloor] of [
    ['neither', undefined, undefined], ['empty declaration', {}, undefined],
    ['empty override', undefined, {}], ['declaration', legacyDeclared, undefined],
    ['override', undefined, legacyOverride], ['both', legacyDeclared, legacyOverride],
  ]) {
    await t.test(name, () => {
      const component = declaredFloor === undefined ? {} : {guardFloor: declaredFloor};
      const stored = storedFloor === undefined ? component : {guardFloor: storedFloor};
      const registryProject = {profile: {repository: 'fixture/contract', workflow: 'ci.yml', job: 'checks',
        allowedPaths: ['docs/a', 'docs/b'], ...component}, pathPolicy: projectPathPolicy, pathAllowlist: projectPathAllowlist};
      const store = {projectIdentity: () => ({projectId: 'fixture'}), container: () => ({config: component}),
        containerConfigOverride: () => ({document: storedFloor === undefined ? v1 : {...v1, guardFloor: storedFloor}}),
        projectConfig: () => ({document: v1})};
      const result = resolveContainerConfig({businessType: 'single-pr', declared: component, projectPathPolicy, projectPathAllowlist,
        projectConfig: {...v1, ...hookSetting}, overrides: storedFloor === undefined ? v1 : {...v1, guardFloor: storedFloor}});
      assert.deepEqual(result.effectivePathFloor, singlePrPathFloor(store, registryProject));
      const {mandatoryNodes, ...effective} = validateContainerFloor(registryProject, stored, true);
      assert.deepEqual(result.guardFloor.effective, effective);
      assert.deepEqual(result.guardFloor.mandatoryNodes, mandatoryNodes);
      if (name === 'neither') assert.equal(result.effectivePathFloor, undefined);
    });
  }
});

test('shared platform writer nodes apply to writers and do not conflict with acceptance', () => {
  const platformFloor = {nodes: {'pretool-r1-r4': true}};
  const containers = [
    {containerId: 'delivery', businessType: 'single-pr'},
    {containerId: 'acceptance', businessType: 'acceptance'},
  ];
  assert.deepEqual(validateParentChangeImpact({containers, platformFloor}), []);
  assert.deepEqual(resolveContainerConfig({...containers[0], platformFloor}).guardFloor.mandatoryNodes, writerNodes);
  const acceptance = resolveContainerConfig({...containers[1], platformFloor});
  assert.deepEqual(acceptance.guardFloor.mandatoryNodes, ['read-only-workspace']);
  assert.deepEqual(acceptance.capabilities, acceptanceDefinition.capabilities);
  assert.equal(acceptance.effectivePathFloor, undefined);
  assert.deepEqual(platformFloor.nodes, {'pretool-r1-r4': true});
});

test('legacy sensitive paths can cover the strict allowlist until a container declares a floor', () => {
  const projectPathAllowlist = {enabled: true, paths: ['private/a']};
  const registryProject = {profile: {repository: 'fixture/contract', workflow: 'ci.yml', job: 'checks',
    allowedPaths: ['private/a']}, pathPolicy: projectPathPolicy, pathAllowlist: projectPathAllowlist};
  const store = {projectIdentity: () => ({projectId: 'fixture'}), container: () => ({config: {}}),
    containerConfigOverride: () => ({document: v1}), projectConfig: () => ({document: v1})};
  assert.equal(singlePrPathFloor(store, registryProject), undefined);

  const parents = {projectPathPolicy, projectPathAllowlist};
  const legacy = {containerId: 'legacy', businessType: 'single-pr', declared: {}, overrides: v1};
  const result = resolveContainerConfig({...parents, ...legacy});
  assert.equal(result.effectivePathFloor, undefined);
  assert.deepEqual(result.guardFloor.effective, {deny: [workflowDeny, 'private/'], allow: ['private/a']});
  assert.deepEqual(validateParentChangeImpact({...parents, containers: [legacy]}), []);

  const declaresFloor = {...legacy, containerId: 'declared', declared: {guardFloor: {}}};
  const overridesFloor = {...legacy, containerId: 'overridden', overrides: {...v1, guardFloor: {}}};
  for (const child of [declaresFloor, overridesFloor]) {
    assert.throws(() => resolveContainerConfig({...parents, ...child}), violation);
  }
  assert.deepEqual(validateParentChangeImpact({...parents, containers: [legacy, declaresFloor, overridesFloor]})
    .map(({containerId, code}) => [containerId, code]), [['declared', violation.code], ['overridden', violation.code]]);
});

test('a parent edit returns each conflicting child without modifying declarations or overrides', () => {
  const containers = [
    {containerId: 'keeps-b', businessType: 'single-pr', overrides: {...v1, guardFloor: {allow: ['docs/b']}}},
    {containerId: 'declares-a', businessType: 'standalone-task', declared: {guardFloor: {allow: ['docs/a']}}},
    {containerId: 'overrides-a', businessType: 'single-pr', overrides: {...v1, guardFloor: {allow: ['docs/a']}}},
    {containerId: 'overrides-deny', businessType: 'single-pr', overrides: {...v1, guardFloor: {deny: [workflowDeny]}}},
  ];
  const original = structuredClone(containers);
  assert.deepEqual(validateParentChangeImpact({containers, projectPathAllowlist}), []);
  const conflicts = validateParentChangeImpact({containers, projectPathPolicy,
    projectPathAllowlist: {enabled: true, paths: ['docs/b']}});
  assert.deepEqual(conflicts.map(({containerId, businessType, code}) => [containerId, businessType, code]), [
    ['declares-a', 'standalone-task', violation.code],
    ['overrides-a', 'single-pr', violation.code],
    ['overrides-deny', 'single-pr', violation.code],
  ]);
  for (const {message} of conflicts.slice(0, 2)) assert.match(message, /白名单/);
  assert.match(conflicts[2].message, /不能移除拒绝项/);
  assert.deepEqual(containers, original);
  const [unknown] = validateParentChangeImpact({containers: [{containerId: 'named', businessType: 'custom'}]});
  assert.deepEqual(unknown, {containerId: 'named', businessType: 'custom', code: invalidContainer.code,
    message: '不支持的容器业务类型「custom」'});
  const child = {containerId: 'disables-node', businessType: 'single-pr', overrides: {...v1, guardFloor: {nodes: {extra: false}}}};
  assert.deepEqual(validateParentChangeImpact({containers: [child]}), []);
  const [nodeConflict] = validateParentChangeImpact({containers: [child], platformFloor: {nodes: {extra: true}}});
  assert.equal(nodeConflict.containerId, child.containerId);
  assert.equal(nodeConflict.code, violation.code);
  assert.match(nodeConflict.message, /extra/);
});

test('AC3: review.maxReviewRounds descriptor bounds match platform-settings and delivery-core constants', () => {
  assert.equal(DEFAULT_MAX_REVIEW_ROUNDS, DELIVERY_DEFAULT_MAX_REVIEW_ROUNDS);
  assert.equal(MIN_MAX_REVIEW_ROUNDS, DELIVERY_MIN_MAX_REVIEW_ROUNDS);
  assert.equal(MAX_MAX_REVIEW_ROUNDS, DELIVERY_MAX_MAX_REVIEW_ROUNDS);
  for (const descriptor of [
    platformSettingField('review.maxReviewRounds'),
    containerConfigField('review.maxReviewRounds'),
    projectConfigFields().find(field => field.path === 'review.maxReviewRounds'),
    containerConfigFields('single-pr').find(field => field.path === 'review.maxReviewRounds'),
  ]) {
    assert.ok(descriptor);
    assert.equal(descriptor.kind, 'integer');
    assert.equal(descriptor.min, MIN_MAX_REVIEW_ROUNDS);
    assert.equal(descriptor.max, MAX_MAX_REVIEW_ROUNDS);
    assert.equal(descriptor.group, 'orchestration');
    assert.deepEqual(descriptor.scopes, ['project', 'container']);
  }
});

test('AC4: every global, project and container registry field has a descriptor and missing descriptors fail', () => {
  const validKinds = new Set(['boolean', 'integer', 'enum', 'floor-json']);
  const validGroups = new Set(['orchestration', 'guards', 'clarification', 'preferences']);
  function assertDescriptor(field, expectedPath, expectedScope) {
    assert.ok(field, `missing descriptor for ${expectedPath}`);
    assert.equal(field.path, expectedPath);
    assert.equal(typeof field.label, 'string');
    assert.ok(field.label.length > 0, expectedPath);
    assert.ok(validKinds.has(field.kind), `${expectedPath}: invalid kind ${field.kind}`);
    assert.ok(validGroups.has(field.group), `${expectedPath}: invalid group ${field.group}`);
    assert.ok(Array.isArray(field.scopes) && field.scopes.includes(expectedScope), `${expectedPath}: missing scope ${expectedScope}`);
  }

  const globalPaths = Object.keys(resolveGlobalConfig().sources);
  assert.deepEqual(GLOBAL_CONFIG_PATHS, globalPaths);
  const globalFields = globalConfigFields();
  assert.deepEqual(globalFields.map(field => field.path), globalPaths);
  for (const path of globalPaths) {
    assertDescriptor(platformSettingField(path), path, 'global');
    assertDescriptor(PLATFORM_SETTING_FIELDS[path], path, 'global');
  }
  assert.equal(platformSettingField('orca.worktreeDisplayName').editable, true);
  assert.equal(platformSettingField('interaction.operatorChannel').editable, false);

  const projectPaths = Object.keys(resolveProjectConfig().sources);
  assert.deepEqual(PROJECT_CONFIG_PATHS, projectPaths);
  const projectFields = projectConfigFields();
  assert.deepEqual(projectFields.map(field => field.path), projectPaths);
  for (const path of projectPaths) {
    assertDescriptor(platformSettingField(path), path, 'project');
  }

  for (const [businessType, definition] of Object.entries(CONTAINER_CONFIG_REGISTRY)) {
    const fields = containerConfigFields(businessType);
    assert.ok(Array.isArray(fields), businessType);
    assert.deepEqual(fields.map(field => field.path), [...definition.fields], businessType);
    for (const path of definition.fields) {
      assertDescriptor(containerConfigField(path), path, 'container');
    }
  }
  assert.equal(containerConfigField('guardFloor').kind, 'floor-json');
  assert.deepEqual(containerConfigFields('acceptance').map(field => field.path), ['guardFloor']);
  assert.equal(containerConfigFields('unknown-business'), undefined);

  assert.throws(
    () => containerConfigFieldsFor([...CONTAINER_CONFIG_REGISTRY['single-pr'].fields, 'undeclared.newField']),
    invalidContainer,
  );
  assert.throws(
    () => containerConfigFieldsFor(['clarification.enabled']),
    invalidContainer,
  );
});
