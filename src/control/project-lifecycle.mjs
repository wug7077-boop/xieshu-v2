import { parsePathPolicy } from '../domain/path-policy.mjs';
import { createHash } from 'node:crypto';
import { parsePathAllowlist, parseProject, projectDigest, requireSinglePrProfile } from '../domain/project.mjs';
import { api } from '../github/api.mjs';
import { inspectWorkflow, observeProject, proveCandidate } from '../github/project-checks.mjs';
import { readProjectChange, readRepoFile, refTip, repositoryInfo, submitProjectChange, workflowPath } from '../github/project-remote.mjs';
import { inspectOperations, inspectProjectWriters, inspectWiring, isReadinessBlocker, observeBasicProject,
  projectHealth } from './project-health.mjs';
import { isProjectGitHooksEnabled, issueRevisionAdmissionSetting } from './config-read.mjs';
import { pathScopeHookUpgradeRequired, pathScopeNeedsCurrentHooks, requireCurrentPathScopeHooks } from './project-git-hooks.mjs';

const fail = message => { throw new Error(message); };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textOf = profile => JSON.stringify(profile, null, 2) + '\n';
const held = operation => operation.state !== 'done';
const matches = (left, right) => left.toLowerCase() === right.toLowerCase();

function workflowTemplate(profile, nodeVersion) {
  if (!/^\d{2}(?:\.\d+){0,2}$/.test(nodeVersion)) fail('请指定生成 CI 使用的 Node.js 版本');
  return [
    'name: Xieshu delivery checks',
    'on:',
    '  pull_request:',
    '    branches: [' + JSON.stringify(profile.baseBranch) + ']',
    '  merge_group:',
    '    types: [checks_requested]',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  required:',
    '    name: ' + JSON.stringify(profile.job),
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - id: checkout',
    '        uses: actions/checkout@v4',
    '        with:',
    '          ref: ${{ github.sha }}',
    '          fetch-depth: 0',
    '          persist-credentials: false',
    '      - name: Merge candidate into latest base branch',
    '        id: prepare',
    "        if: github.event_name == 'pull_request' && github.run_attempt > 1",
    '        env:',
    '          GITHUB_TOKEN: ${{ github.token }}',
    '          BASE_REF: ${{ github.event.pull_request.base.ref }}',
    '          HEAD_SHA: ${{ github.event.pull_request.head.sha }}',
    '        run: |',
    '          set -eu',
    "          printf '%s' \"$HEAD_SHA\" | grep -Eq '^[0-9a-f]{40}$'",
    '          git check-ref-format "refs/heads/$BASE_REF"',
    '          fetch_origin() {',
    '            if [ -n "${GITHUB_TOKEN:-}" ]; then',
    "              AUTH=$(printf 'x-access-token:%s' \"$GITHUB_TOKEN\" | base64 | tr -d '\\n')",
    '              SERVER=${GITHUB_SERVER_URL:-https://github.com}',
    '              git -c "http.${SERVER%/}/.extraheader=AUTHORIZATION: basic $AUTH" fetch --no-tags origin "$@"',
    '            else',
    '              git fetch --no-tags origin "$@"',
    '            fi',
    '          }',
    '          fetch_origin "refs/heads/$BASE_REF"',
    '          BASE_SHA=$(git rev-parse --verify "FETCH_HEAD^{commit}")',
    '          fetch_origin "$HEAD_SHA"',
    '          git rev-parse --verify "${HEAD_SHA}^{commit}" >/dev/null',
    '          git checkout --detach "$BASE_SHA"',
    '          git -c user.name=xieshu-ci -c user.email=xieshu-ci@users.noreply.github.com -c commit.gpgSign=false -c core.hooksPath=/dev/null merge --no-ff --no-edit -m "Xieshu rerun verification merge" "$HEAD_SHA"',
    '          TESTED_SHA=$(git rev-parse HEAD)',
    '          test "$(git show -s --format=%P HEAD)" = "$BASE_SHA $HEAD_SHA"',
    '          echo "base=$BASE_SHA" >> "$GITHUB_OUTPUT"',
    '          echo "commit=$TESTED_SHA" >> "$GITHUB_OUTPUT"',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: ' + JSON.stringify(nodeVersion),
    '      - run: npm ci --ignore-scripts',
    '      - run: npm test',
    '      - name: Record tested revision',
    '        id: verify',
    '        env:',
    '          TESTED_SHA: ${{ steps.prepare.outputs.commit || steps.checkout.outputs.commit }}',
    '          HEAD_SHA: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}',
    '          BASE_SHA: ${{ steps.prepare.outputs.base || github.event.pull_request.base.sha || github.event.merge_group.base_sha }}',
    '        run: |',
    '          set -eu',
    '          test "$(git rev-parse HEAD)" = "$TESTED_SHA"',
    '          if [ "$GITHUB_EVENT_NAME" = pull_request ] && [ "$GITHUB_RUN_ATTEMPT" -gt 1 ]; then',
    '            test "$BASE_SHA" = "$(git rev-parse HEAD^1)"',
    '          else',
    '            test "$TESTED_SHA" = "$GITHUB_SHA"',
    '          fi',
    '          if [ "$GITHUB_EVENT_NAME" = pull_request ]; then',
    '            test "$(git show -s --format=%P HEAD)" = "$BASE_SHA $HEAD_SHA"',
    '          else',
    '            test "$HEAD_SHA" = "$GITHUB_SHA"',
    '            git merge-base --is-ancestor "$BASE_SHA" "$GITHUB_SHA"',
    '          fi',
    '          jq -n --arg repo "$GITHUB_REPOSITORY" --arg event "$GITHUB_EVENT_NAME" --arg run "$GITHUB_RUN_ID" --argjson attempt "$GITHUB_RUN_ATTEMPT" --arg head "$HEAD_SHA" --arg base "$BASE_SHA" --arg tested "$TESTED_SHA" \'{repository:$repo,event:$event,runId:$run,attempt:$attempt,headSha:$head,baseSha:$base,testedSha:$tested,mode:"full",reason:"项目完整测试",suites:["npm test"],status:"passed"}\' > "$RUNNER_TEMP/delivery-verification.json"',
    '          echo "artifact=delivery-verification-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$HEAD_SHA-$BASE_SHA-$TESTED_SHA" >> "$GITHUB_OUTPUT"',
    '      - uses: actions/upload-artifact@v4',
    '        with:',
    '          name: ${{ steps.verify.outputs.artifact }}',
    '          path: ${{ runner.temp }}/delivery-verification.json',
    '          if-no-files-found: error',
    '',
  ].join('\n');
}

function changeFor(repository, repositoryId, baseBranch, baseSha, path, original, after) {
  return {repository, repositoryId, baseBranch, baseSha, path, before: original?.sha ?? null, after};
}

export function projectLifecycle(store, {request = api, readOperations = inspectOperations, readWriters = inspectProjectWriters, health = projectHealth,
  submit = submitProjectChange, readChange = readProjectChange, maxAgeMs = 30 * 60 * 1000} = {}) {
  function requireProject(repository) {
    const project = store.get(repository);
    if (!project) fail('项目尚未登记');
    return project;
  }

  function setIssuePolicy(repository, mode) {
    if (mode !== 'required' && mode !== 'off') fail('工单准入模式须为 required 或 off');
    return store.transaction(() => {
      const project = requireProject(repository);
      if (!['active', 'paused'].includes(project.state)) fail('项目接入验收后才可配置工单准入');
      if (project.issuePolicy !== mode) store.put({...project, issuePolicy: mode});
      return {repository: project.profile.repository, state: project.state, issuePolicy: mode};
    });
  }
  /** 只影响之后登记的新普通工单；名单和开关一起保存，无效输入不写入。省略名单时沿用已保存的清单。 */
  function setPathAllowlist(repository, enabled, text, commit = action => store.transaction(action)) {
    const reject = message => { throw Object.assign(new Error(message), {status: 422, code: 'invalid-path-allowlist'}); };
    if (typeof enabled !== 'boolean') reject('路径白名单开关须为 on 或 off');
    let supplied;
    let invalidPaths;
    if (text !== undefined) {
      try { supplied = [...parsePathAllowlist(text)]; }
      catch (error) { invalidPaths = error; }
    }
    // Parse outside the lock and let the commit check any existing receipt before reporting validation errors.
    const apply = hooksChecked => commit(() => {
      if (invalidPaths) reject(invalidPaths.message);
      const project = store.get(repository);
      if (!project) reject('项目尚未登记');
      if (!['active', 'paused'].includes(project.state)) reject('项目接入验收后才可配置路径白名单');
      const paths = supplied ?? project.pathAllowlist?.paths ?? requireSinglePrProfile(project.profile).allowedPaths;
      if (enabled && !paths.length) reject('启用路径白名单时清单不能为空');
      if (enabled && pathScopeNeedsCurrentHooks({allowlist: paths}) && !hooksChecked) {
        throw pathScopeHookUpgradeRequired(project.profile.repository);
      }
      store.put({...project, pathAllowlist: {enabled, paths}}, {inTransaction: true});
      return {repository: project.profile.repository, state: project.state, pathAllowlist: {enabled, paths}};
    });
    const project = enabled && !invalidPaths && store.get(repository);
    if (!project || !['active', 'paused'].includes(project.state)) return apply(false);
    const pin = {allowlist: supplied ?? project.pathAllowlist?.paths ?? project.profile.allowedPaths};
    if (!pathScopeNeedsCurrentHooks(pin)) return apply(false);
    const canonical = project.profile.repository;
    return requireCurrentPathScopeHooks(canonical, pin, {
      installationRequested: () => isProjectGitHooksEnabled(store, canonical, 'single-pr-default'),
    }).then(() => apply(true), error => commit(() => { throw error; }));
  }
  function setPathPolicy(repository, value) {
    return store.transaction(() => {
      const project = requireProject(repository);
      if (!['active', 'paused'].includes(project.state)) fail('项目接入验收后才可配置路径门禁');
      const {pathPolicy: previous, ...row} = project;
      if (value === undefined) return previous ?? null;
      const pathPolicy = value === null ? null : parsePathPolicy(project.profile.repository, value);
      store.put(pathPolicy ? {...row, pathPolicy} : row);
      return pathPolicy;
    });
  }

  function rememberPlan(plan) {
    const result = {...plan, id: hash(plan)};
    store.putPlan(result);
    return result;
  }

  async function planOnboard(profileInput, {nodeVersion, control, dependencyWorkflow} = {}) {
    const profile = parseProject(profileInput);
    if (!profile.workflow) {
      if (nodeVersion || control || dependencyWorkflow) fail('基础项目接入只登记仓库和目标分支，无需 CI 或控制仓参数');
      const {repositoryId, baseSha} = await observeBasicProject(profile, request);
      const current = store.get(profile.repository);
      return rememberPlan({kind: 'onboard', profile, repositoryId, targetBase: baseSha,
        ...(current?.state === 'removed' && {afterOffboardPlan: current.offboardPlan})});
    }
    const observed = await observeProject(profile, request);
    const {repo, baseSha, file} = observed;
    if (repo.archived || repo.disabled) fail('目标仓库已归档或停用');
    if (dependencyWorkflow) parseProject({...profile, workflow: dependencyWorkflow});
    let workflowChange;
    let profileChange;
    if (file) {
      const invalid = inspectWorkflow(file.text, profile);
      if (invalid) fail(invalid + '；请先在目标项目修正 CI');
    } else {
      if (!nodeVersion) fail('没有可复用的 workflow；请指定 --node-version 生成 npm 引导 CI');
      const [pkg, lock] = await Promise.all(['package.json', 'package-lock.json'].map(path =>
        readRepoFile(profile.repository, path, baseSha, request)));
      if (!pkg || !lock || typeof JSON.parse(pkg.text).scripts?.test !== 'string') {
        fail('npm 引导 CI 需要基线已有 package-lock.json 和 npm test');
      }
      workflowChange = changeFor(profile.repository, repo.id, profile.baseBranch, baseSha, workflowPath(profile), null,
        workflowTemplate(profile, nodeVersion));
    }
    if (control) {
      const target = parseProject({...profile, repository: control.repository, baseBranch: control.branch});
      const info = await repositoryInfo(target.repository, request);
      if (!Number.isSafeInteger(info.id) || !info.full_name || !matches(info.full_name, target.repository) || info.archived || info.disabled) fail('控制仓身份不符或已停用');
      const tip = await refTip(target.repository, target.baseBranch, request);
      if (!tip) fail('控制仓分支不可读');
      const path = 'profiles/managed/' + profile.repository.toLowerCase() + '.json';
      const original = await readRepoFile(target.repository, path, tip, request);
      let reusable;
      try { reusable = original && projectDigest(JSON.parse(original.text)) === projectDigest(profile); }
      catch { reusable = false; }
      if (original && !reusable) fail('控制仓已有不同项目清单，请先人工核对');
      profileChange = changeFor(target.repository, info.id, target.baseBranch, tip, path, original, original ? original.text : textOf(profile));
    }
    const current = store.get(profile.repository);
    return rememberPlan({kind: 'onboard', profile, repositoryId: repo.id, targetBase: baseSha,
      ...(current?.state === 'removed' && {afterOffboardPlan: current.offboardPlan}),
      workflowBlob: file?.sha ?? null, ...(workflowChange && {workflowChange}),
      ...(profileChange && {profileChange}), ...(dependencyWorkflow && {dependencyWorkflow})});
  }

  async function updateOperations(repository) {
    const observations = await readOperations(store.operations(repository), { store });
    store.transaction(() => {
      for (const operation of observations) {
        if (store.operation(repository, operation.id)?.state === 'reserved') store.putOperation(repository, operation);
      }
      const rows = store.operations(repository);
      for (const operation of rows.filter(row => row.state === 'awaiting-publication')) {
        const publication = rows.find(row => row.type === 'slicePrDelivery' && row.state === 'done' &&
          row.publicationMerged === true && row.sourceWorkflowId === operation.workflowId &&
          row.sourceRunId === operation.runId);
        if (publication) store.putOperation(repository, {...operation, state: 'done', publication: publication.workflowId});
      }
    });
    const operations = store.operations(repository).filter(held);
    let writers;
    try {
      writers = (await readWriters(repository)).filter(writer => !operations.some(row =>
        row.type === 'writer' && row.operationId === writer.id && row.workspaceIdentity === writer.workspaceIdentity));
    } catch {
      writers = [{id: 'writer-inventory', type: 'writer', state: 'unknown', workflowId: null}];
    }
    store.transaction(() => {
      const row = requireProject(repository);
      store.put({...row, writers});
    });
    return [...operations, ...writers];
  }

  async function planOffboard(repository) {
    const project = requireProject(repository);
    if (project.state !== 'paused') fail('请先暂停接单');
    if ((await updateOperations(repository)).length) fail('仍有在途任务、待发布切片或工作树写入占用');
    if (store.hasActiveReadonlyWorkspace(repository)) fail('仍有只读验收工作树占用');
    const changes = [];
    const retained = [];
    for (const change of [project.workflowChange, project.profileChange].filter(Boolean)) {
      const tip = await refTip(change.repository, change.baseBranch, request);
      if (!tip) fail('待清理文件的目标分支不可读');
      const original = await readRepoFile(change.repository, change.path, tip, request);
      if (!original) continue;
      if (change.before !== null || original.text !== change.after) {
        retained.push({repository: change.repository, path: change.path, sha: original.sha});
      } else {
        changes.push(changeFor(change.repository, change.repositoryId, change.baseBranch, tip, change.path, original, null));
      }
    }
    if (!project.workflowChange && project.profile.workflow) retained.push({repository, path: workflowPath(project.profile), reason: 'reused'});
    return rememberPlan({kind: 'offboard', profile: project.profile, fromPlan: project.onboardPlan, changes, retained});
  }

  async function inspectRemoval(change, id) {
    const receipt = await readChange(change, id, request);
    // A pending PR can still be merged. Keep it open for operator resolution.
    if (receipt?.state === 'open') return {receipt, complete: false};
    const tip = await refTip(change.repository, change.baseBranch, request);
    if (!tip) fail('待清理文件的目标分支不可读');
    const file = await readRepoFile(change.repository, change.path, tip, request);
    if (!file) return {receipt, complete: true};
    if (file.sha !== change.before) {
      return {receipt, complete: true, retained: {repository: change.repository, path: change.path,
        sha: file.sha, reason: 'changed-after-plan'}};
    }
    return {receipt: receipt ?? await submit(change, id, request), complete: false};
  }

  async function apply(id, expectedRepository) {
    const plan = store.plan(id);
    if (!plan) fail('需要先生成计划并确认完整计划 ID');
    const repository = plan.profile.repository;
    if (expectedRepository && !matches(repository, expectedRepository)) fail('确认的仓库与原计划不符');
    if (plan.kind === 'onboard' && !plan.profile.workflow) {
      const current = store.get(repository);
      if (current?.onboardPlan === id) return current;
      const {repositoryId, baseSha} = await observeBasicProject(plan.profile, request);
      if (repositoryId !== plan.repositoryId || baseSha !== plan.targetBase) fail('仓库身份或目标分支已变化，请重新生成计划');
      return activateProject(() => {
        const row = store.get(repository);
        if (row?.onboardPlan === id) return row;
        if (row && (row.state !== 'removed' || row.offboardPlan !== plan.afterOffboardPlan)) {
          fail('该仓库已有接入计划，需沿原计划继续');
        }
        return store.put({profile: plan.profile, repositoryId, state: 'active', onboardPlan: id,
          installSubmitted: true, receipts: [],
          previousPlans: row ? [...(row.previousPlans ?? []), row.onboardPlan, row.offboardPlan] : []});
      });
    }
    if (plan.kind === 'offboard') await updateOperations(repository);
    const initial = store.transaction(() => {
      const current = store.get(repository);
      if (plan.kind === 'onboard') {
        if (current?.onboardPlan === id) return current;
        if (current && (current.state !== 'removed' || current.offboardPlan !== plan.afterOffboardPlan)) {
          fail('该仓库已有接入计划，需沿原计划继续');
        }
        const row = {profile: plan.profile, repositoryId: plan.repositoryId, state: 'installing',
          onboardPlan: id, receipts: [], previousPlans: current ? [...(current.previousPlans ?? []), current.onboardPlan, current.offboardPlan] : [],
          workflowBlob: plan.workflowBlob, workflowChange: plan.workflowChange,
          profileChange: plan.profileChange, dependencyWorkflow: plan.dependencyWorkflow};
        store.put(row);
        return row;
      }
      if (current?.offboardPlan === id) return current;
      if (current?.state !== 'paused' || current.onboardPlan !== plan.fromPlan ||
          (store.operations(repository).some(held) || current.writers?.length ||
            store.hasActiveReadonlyWorkspace(repository))) fail('退出计划已失效或项目尚未排空');
      const row = {...current, state: 'removing', offboardPlan: id, removalReceipts: [], retained: plan.retained};
      store.put(row);
      return row;
    });
    if (plan.kind === 'onboard' && initial.state !== 'installing' || plan.kind === 'offboard' && initial.state === 'removed') {
      return initial;
    }
    const changes = plan.kind === 'offboard' ? plan.changes :
      [plan.workflowChange, plan.profileChange].filter(change => change?.before === null);
    const offboarding = plan.kind === 'offboard';
    const receiptsField = offboarding ? 'removalReceipts' : 'receipts';
    let complete = true;
    for (const change of changes) {
      const observation = offboarding ? await inspectRemoval(change, id) : {
        receipt: initial.installSubmitted ? await readChange(change, id, request) : await submit(change, id, request),
      };
      const {receipt, retained} = observation;
      if (!receipt && !observation.complete) fail('管理 PR 回执暂不可读，请稍后核对');
      if (!observation.complete) complete = false;
      store.transaction(() => {
        const row = requireProject(repository);
        const next = {...row};
        if (receipt) {
          const others = row[receiptsField].filter(item => item.repository !== receipt.repository || item.path !== receipt.path);
          next[receiptsField] = [...others, receipt];
        }
        if (retained) {
          const others = row.retained.filter(item => item.repository !== retained.repository || item.path !== retained.path);
          next.retained = [...others, retained];
        }
        store.put(next);
      });
    }
    store.transaction(() => {
      const row = requireProject(repository);
      if (!offboarding && row.onboardPlan === id) store.put({...row, installSubmitted: true});
      if (offboarding && complete && row.offboardPlan === id && row.state === 'removing') {
        store.put({...row, state: 'removed', removedAt: new Date().toISOString()});
      }
    });
    return requireProject(repository);
  }

  async function doctor(repository) {
    const project = requireProject(repository);
    const outstanding = await updateOperations(repository);
    const snapshot = project.state === 'removed' ? {checkedAt: new Date().toISOString(), checks: []} :
      await health(project, {request});
    store.transaction(() => {
      const row = requireProject(repository);
      if (row.onboardPlan === project.onboardPlan) store.put({...row, health: snapshot});
    });
    return {project: requireProject(repository), outstanding};
  }

  async function verify(repository, pr, sha, {workflowBlob} = {}) {
    const project = requireProject(repository);
    if (!['installing', 'active', 'paused'].includes(project.state)) fail('当前项目阶段不能接入');
    if (!project.profile.workflow) {
      if (pr !== undefined || sha !== undefined || workflowBlob !== undefined) fail('基础项目验收只需提供仓库名');
      const {repositoryId} = await observeBasicProject(project.profile, request);
      if (repositoryId !== project.repositoryId) fail('登记后的 GitHub 仓库身份已变化');
      return activateProject(() => {
        const row = requireProject(repository);
        if (row.onboardPlan !== project.onboardPlan || row.state !== project.state) fail('核对期间项目状态已变化');
        return store.put({...row, state: 'active'});
      });
    }
    if (pr === undefined || sha === undefined) fail('单 PR 项目验收需要 PR 编号和完整候选 SHA');
    if (workflowBlob !== undefined && (!project.evidence || !/^[a-f0-9]{40}$/.test(workflowBlob))) {
      fail('重新固定 workflow 需要已验收的项目和目标文件的完整 Git blob SHA');
    }
    const expected = workflowBlob === undefined ? project : {...project, workflowBlob};
    const {report, observed} = await inspectWiring(expected, request);
    if (report.status !== 'pass') fail(report.detail);
    if (!project.evidence && project.workflowChange && observed.file.text !== project.workflowChange.after) fail('目标分支 CI 与已确认的计划不同');
    const changes = [project.workflowChange, project.profileChange].filter(change => change?.before === null);
    const receipts = await Promise.all(changes.map(change => readChange(change, project.onboardPlan, request)));
    if (receipts.some(receipt => receipt?.state !== 'merged')) fail('引导 PR 尚未由维护者合入');
    const evidence = await proveCandidate(project.profile, pr, sha, request, {requireVerification: true});
    if (evidence.status !== 'passed' || evidence.workflowBlob !== observed.file.sha) {
      fail('接入 PR 需要对应完整 SHA 的成功 job、当前基线的交付验证回执，以及与目标分支相同的 workflow');
    }
    const snapshot = await health({...project, workflowBlob: observed.file.sha}, {request});
    if (snapshot.checks.some(isReadinessBlocker)) {
      store.transaction(() => {
        const row = requireProject(repository);
        if (row.onboardPlan === project.onboardPlan) store.put({...row, health: snapshot});
      });
      fail('流程配合检查未通过，请用 doctor 查看详情');
    }
    return activateProject(() => {
      const row = requireProject(repository);
      if (row.onboardPlan !== project.onboardPlan || row.state !== project.state || row.workflowBlob !== project.workflowBlob) {
        fail('核对期间项目状态或固定的 workflow 已变化');
      }
      const next = {...row, state: 'active', receipts, evidence: {...evidence, verifiedAt: snapshot.checkedAt}, health: snapshot,
        workflowBlob: observed.file.sha};
      store.put(next);
      return next;
    });
  }

  function activateProject(action) {
    const result = store.transaction(() => {
      // Another project may share the Git common directory or the user hook installation.
      const blocked = store.uninstallAdmissionBlocker();
      return blocked ? {blocked} : {project: action()};
    });
    if (result.blocked) throw Object.assign(new Error(result.blocked), {status: 409, code: result.blocked});
    return result.project;
  }

  async function pause(repository, commit = store.transaction) {
    const reject = message => { throw Object.assign(new Error(message), {status: 422, code: 'pause-rejected'}); };
    const project = store.get(repository);
    if (!project) reject('项目尚未登记');
    let receipts = project.receipts;
    if (project.state === 'installing') {
      if (!project.installSubmitted) reject('接入写入仍待确认，先用原计划核对回执');
      const changes = [project.workflowChange, project.profileChange].filter(change => change?.before === null);
      receipts = await Promise.all(changes.map(change => readChange(change, project.onboardPlan, request)));
      if (receipts.some(receipt => !['merged', 'closed'].includes(receipt?.state))) {
        reject('引导 PR 仍开放或待核对，先在 GitHub 结束该 PR');
      }
    }
    return commit(() => {
      const row = store.get(repository);
      if (!['active', 'installing', 'paused'].includes(row?.state) || row.onboardPlan !== project.onboardPlan ||
          row.state !== project.state) reject('项目状态已变化，重新核对后再暂停');
      const result = {...row, state: 'paused', ...(project.state === 'installing' && {receipts})};
      store.put(result);
      return result;
    });
  }

  function discardSlices(repository, workflowId, runId) {
    return store.transaction(() => {
      if (requireProject(repository).state !== 'paused') fail('请先暂停项目');
      const rows = store.operations(repository);
      const item = rows.find(operation => operation.type === 'parallelSliceCollection' &&
        operation.workflowId === workflowId && operation.runId === runId && operation.state === 'awaiting-publication');
      if (!item || rows.some(operation => operation.sourceWorkflowId === workflowId && operation.sourceRunId === runId && held(operation))) {
        fail('找不到可放弃的待发布收集 Run，或对应发布仍在途');
      }
      store.putOperation(repository, {...item, state: 'done', discarded: true});
      return {workflowId, runId, state: 'discarded'};
    });
  }

  function list(repository) {
    const rows = repository ? [requireProject(repository)] : store.projects();
    return rows.map(({temporalAddress, ...project}) => {
      const repo = project.profile.repository;
      const health = project.health;
      // 历史巡检不能证明当前守护进程可用。保留其他检查的原始结论，等下次巡检更新。
      const legacy = health?.checks.some(check => check.name === 'Temporal');
      if (legacy) {
        project.health = {...health, checks: health.checks.filter(check => check.name !== 'Temporal')};
      }
      const issuePolicy = project.issuePolicy !== undefined
        ? {value: project.issuePolicy, source: 'project'}
        : project.profile.issueAdmission !== undefined
          ? {value: project.profile.issueAdmission, source: 'profile'}
          : {value: 'off', source: 'default'};
      const requireApprovedRevision = issueRevisionAdmissionSetting(store, repo);
      return {project, profileDigest: projectDigest(project.profile), stale: !health || legacy || Date.now() - Date.parse(health.checkedAt) > maxAgeMs,
        outstanding: [...store.operations(repo).filter(held), ...(project.writers ?? [])], plans: store.plans(repo),
        admission: {issuePolicy, requireApprovedRevision}};
    });
  }
  return {planOnboard, planOffboard, apply, verify, pause, doctor, list, discardSlices, updateOperations,
    setIssuePolicy, setPathAllowlist, setPathPolicy};
}
