import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { validateCatalog } from '@xieshu-v2/quality-center/catalog';
import { regressionPlan, businessProtection, businessSummary } from '@xieshu-v2/quality-center/impact';
import { deliveryFor, isEarlier, previousFor, recordIssues, roundKind, roundLabels } from '@xieshu-v2/quality-center/projection';
import { auditProject, qualityPortfolio, registrationPlan, templates } from '@xieshu-v2/quality-center/governance';
import { dataFreshness, issueTrackingPortfolio } from '@xieshu-v2/quality-center/issue-tracking';
import { scanProject } from './scan.mjs';
import { assessmentDigests, normalizeBusinessBaseline, normalizeSnapshot, readQualityRecords, governanceOf } from '@xieshu-v2/quality-center/records';
import { collect, discover, registrationInventory, selectorInventory, validateSelectors } from './adapters/index.mjs';
import { registrationDraft, registerDraft, registerRules, verifyRegistrationFiles } from './enrollment.mjs';
import { architecture, checkout, trackedFiles } from './checkout.mjs';
import { ciPlan, bindPlan, shardReceipt, mergeShards, verifyDeliveryCheckout } from './ci.mjs';
import { importRecords } from './center.mjs';
import { beginRound, finishRound, refreshMainline } from './mainline.mjs';
import { readDependencies } from './dependencies.mjs';

const center = path.resolve(import.meta.dirname, '../../.xieshu/reports/engineering-quality/center');
const usage = [
  'xieshu quality --version',
  'xieshu quality init [--root DIR] [--adapter node|python] [--template FILE] [--templates node,module,plugin] [--catalog FILE]',
  'xieshu quality discover [--root DIR] [--adapter node|python] [--output FILE]',
  'xieshu quality enroll [--root DIR] [--catalog FILE] [--review FILE | --rules FILE] --output FILE',
  'xieshu quality doctor [--root DIR] [--catalog FILE] [--observations FILE]',
  'xieshu quality ci-plan --catalog FILE --repository OWNER/REPO --head SHA --trigger pull_request|approved_retest|merge_group --run ID --runtime LABEL [--delivery FILE [--pr NUMBER]] [--shards N] [--root DIR] --output FILE',
  'xieshu quality ci-merge --plan FILE --catalog FILE --receipts DIR --output FILE',
  'xieshu quality self --output FILE [--round development|mainline] [--directory DIR]',
  'xieshu quality collect [--whole-files] [--jobs 1..8] [--round mainline|development|pr|experiment | --ci-plan FILE --shard N] [--root DIR] [--catalog FILE] [--interfaces FILE] [--observations FILE] [--output FILE] [--directory DIR]',
  'xieshu quality business --report FILE [--baseline FILE] [--previous FILE] [--directory DIR] [--component ID] [--contract ID] [--dependency NAME] [--output FILE]',
  'xieshu quality impact --report FILE [--previous FILE] [--component ID] [--contract ID] [--dependency npm/NAME] [--directory DIR]',
  'xieshu quality plan --report FILE [--previous FILE | --directory DIR] [--output FILE]',
  'xieshu quality patrol --report FILE [--previous FILE | --directory DIR] [--output FILE]',
  'xieshu quality onboard --registry FILE [--workspace DIR] [--config FILE] --output FILE',
  'xieshu quality remediate list --repository OWNER/REPO [--directory DIR]',
  'xieshu quality remediate preview --repository OWNER/REPO --group ID --action analyze|deliver [--issue N] [--directory DIR]',
  'xieshu quality remediate dispatch --repository OWNER/REPO --group ID --action analyze|deliver [--issue N] --config FILE --confirm SHA256 [--registry FILE] [--directory DIR]（真实委派）',
  'xieshu quality remediate refresh [--registry FILE] [--config FILE] [--directory DIR] [--offline]',
  'xieshu quality service configure [--registry FILE] [--config FILE] [--directory DIR] [--mode refresh|collect] [--interval MINUTES] [--timeout MINUTES] [--retest-after MINUTES] [--offline]',
  'xieshu quality service start|stop|status|run-now|remove [--registry FILE]（由同名册的 xieshu daemon 托管）',
  'xieshu quality sync [--registry FILE] [--config FILE] [--mode refresh|collect|retest] [--interval MINUTES] [--retest-after MINUTES] [--directory DIR] [--offline]',
  'xieshu quality mainline [--root DIR] [--directory DIR] [--offline]',
  'xieshu quality overview [--kind mainline|development|pr|experiment|legacy|all] [--directory DIR]',
  'collect 默认采集开发轮次。mainline 核对远端默认分支并保存本机基准。overview 默认只看已核对的主线版本。',
  'xieshu quality mcp [--directory DIR]（只读标准输入输出）',
  'xieshu quality publish [--report FILE [--delivery-digest SHA256]] [--links FILE] [--business FILE] [--experiment FILE] [--shadow FILE] [--verification FILE] [--assessment FILE] [--directory DIR] [--offline]',
  '默认清单在目标仓 .xieshu/quality/project.json。显式文件路径相对调用目录。publish 只写本机测试中心。',
  '仅在可信检出执行 collect。退出码 1 表示有待复核项，2 表示操作失败。',
].join('\n');
const options = {
  init: ['root', 'catalog', 'adapter', 'template', 'templates'], discover: ['root', 'adapter', 'output'],
  enroll: ['root','catalog','review','rules','output'],
  'ci-plan': ['root','catalog','repository','head','trigger','run','runtime','shards','delivery','pr','output'],
  'ci-merge': ['plan','catalog','receipts','output'],
  self: ['output','round','directory'],
  doctor: ['root', 'catalog', 'observations'], collect: ['whole-files','jobs','round','ci-plan','shard','root', 'catalog', 'interfaces', 'observations', 'output','directory'],
  business: ['report','baseline','previous','component','contract','dependency','directory','output'],
  impact: ['report', 'previous', 'component', 'contract', 'dependency', 'directory'],
  plan: ['report','previous','directory','output'], overview: ['directory','kind'], mcp: ['directory'],
  onboard: ['registry','workspace','config','output'],
  sync: ['registry','config','mode','interval','retest-after','directory','offline'],
  mainline: ['root','directory','offline'],
  patrol: ['report','previous','directory','output'],
  publish: ['links','delivery-digest','business','verification','report', 'experiment', 'shadow', 'assessment', 'directory', 'offline'],
};
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const show = value => console.log(JSON.stringify(value, null, 2));
function save(file, value) {
  if (!file) return show(value);
  const pretty = JSON.stringify(value, null, 2);
  writeFileSync(file, (Buffer.byteLength(pretty) >= 2 ** 20 ? JSON.stringify(value) : pretty) + '\n', {flag: 'wx'});
}

function defaultDirectory(root) {
  let dir = root;
  for (const name of ['.xieshu', 'quality']) {
    dir = path.join(dir, name);
    if (!existsSync(dir)) mkdirSync(dir);
    if (!lstatSync(dir).isDirectory()) throw new Error('默认配置目录不能是符号链接或文件');
  }
}

function adapterOf(root, selected) {
  if (selected) return selected;
  const node = existsSync(path.join(root, 'package.json'));
  const python = ['pyproject.toml', 'requirements.txt', 'setup.py'].some(name => existsSync(path.join(root, name)));
  if (node === python) throw new Error('请使用 --adapter node 或 --adapter python 指明采集方式');
  return node ? 'node' : 'python';
}

function mappings(catalog) {
  const links = new Set(catalog.cases.flatMap(item => item.behaviorIds));
  const components = new Set(catalog.behaviors.flatMap(item => item.componentIds));
  const unmapped = catalog.behaviors.filter(item => !links.has(item.id)).map(item => item.id);
  const unlinked = catalog.components.filter(item => !components.has(item.id)).map(item => item.id);
  return {unmapped,unlinked};
}

// L2 and L3 describe runs owned by the project. Keep their IDs in the
// snapshot even when a local adapter cannot supply the corresponding evidence.
const localCase = item => item.level === 'L0' || item.level === 'L1';
function executionScope({cases}) {
  const byLevel = {L0:[],L1:[],L2:[],L3:[]};
  const localIds = [], externalIds = [];
  for (const item of cases) {
    byLevel[item.level].push(item.id);
    (localCase(item) ? localIds : externalIds).push(item.id);
  }
  return {localIds,externalIds,byLevel};
}

function saveReport(report, output, missing = []) {
  const {catalog,headSha,runId,files} = report;
  const {unmapped,unlinked} = mappings(catalog);
  const audit = auditProject(report);
  const passed = files.filter(row => row.success).flatMap(row => row.results).filter(row => row.status === 'pass').length;
  const unresolvedDependencies = (report.unresolvedDependencies ?? []).map(item => item.name);
  const needsReview = Boolean(report.dirty || report.checkoutChanged || !catalog.cases.length ||
    unmapped.length || unlinked.length || missing.length || unresolvedDependencies.length ||
    (catalog.quality && audit.findings.length) || passed !== catalog.cases.length || files.some(row => !row.success));
  const summary = {repository:catalog.repository,headSha,runId,kind:roundKind(report),audit,requested:catalog.cases.length,passed,
    execution:executionScope(catalog),needsReview,unresolvedDependencies,unmapped,unlinked,missing};
  save(output,{...report,summary});
  if (output) show(summary);
  if (needsReview) process.exitCode = 1;
}

function inspect(root, catalog, adapter, revision) {
  if (catalog.repository !== revision.repository) throw new Error('清单与检出仓库不匹配');
  validateCatalog(catalog, {importOnly: true});
  validateSelectors(adapter, {cases:catalog.cases.filter(localCase)});
  const execution = executionScope(catalog);
  const {unmapped,unlinked} = mappings(catalog);
  const missing = [...new Set([...catalog.cases.map(row => row.file),
    ...catalog.components.flatMap(item => item.paths ?? [])])].filter(file => {
    const full = path.join(root, file);
    return !existsSync(full) || realpathSync(full) !== full;
  });
  return {...revision, adapter, components: catalog.components.length, cases: catalog.cases.length,
    execution, unmapped, unlinked, missing, needsReview: !!(revision.dirty || execution.externalIds.length || !catalog.cases.length ||
      missing.length || unmapped.length || unlinked.length)};
}

function mergeDependencies(found, declared = [], adapter) {
  // A manifest supplies consumer links. A dynamic observation takes precedence
  // over a stale pinned version in the mapping.
  const rows = [...found], unresolvedDependencies = [];
  for (const item of declared) {
    const index = rows.findIndex(row => (row.ecosystem ?? 'npm') === (item.ecosystem ?? 'npm') &&
      row.source === item.source && row.name === item.name && (row.kind === item.kind || row.ecosystem === 'pypi'));
    const collectedSource = adapter === 'python' ? item.ecosystem === 'pypi' && item.source === 'requirements.txt'
      : (item.ecosystem ?? 'npm') === 'npm';
    if (index >= 0) rows[index] = {...item, version: rows[index].version, declared: rows[index].declared};
    else if (collectedSource) unresolvedDependencies.push(item);
    else rows.push(item);
  }
  return {dependencies: rows, unresolvedDependencies};
}

async function comparison(values,{records,standalone=false}={}) {
  if (!values.report) throw new Error('请提供 --report');
  const current = normalizeSnapshot(read(values.report));
  const repository = current.catalog.repository;
  let previous;
  if (values.previous !== undefined) {
    previous = normalizeSnapshot(read(values.previous));
    if (previous.catalog.repository !== repository || previous.runId === current.runId || !isEarlier(current,previous)) {
      throw new Error('请选择同仓更早的独立对照轮次');
    }
  }
  if (!records && (previous || standalone)) return {current,previous,issues:[]};
  records ??= await readQualityRecords(values.directory ?? center);
  const existing = records.snapshots.find(row => row.catalog.repository === repository && row.runId === current.runId);
  if (existing && !isDeepStrictEqual(existing,current)) throw new Error('快照目录中的同一运行与输入报告冲突');
  return {current,previous:previous ?? previousFor(current,records),issues:recordIssues(records,repository)};
}

async function impact(values) {
  const {current,previous} = await comparison(values);
  const repository = current.catalog.repository;
  const plan = regressionPlan(current, previous, values);
  show({repository, kind:roundKind(current), runId: current.runId, headSha: current.headSha, previousRunId: previous?.runId ?? null, ...plan});
}

async function main([action, ...args]) {
  if (!action || ['help', '-h', '--help'].includes(action) || args.includes('--help')) return console.log(usage);
  if (action === '--version' && !args.length) {
    const {version} = read(new URL(import.meta.resolve('@xieshu-v2/quality-center/package.json')));
    return show({tool: 'xieshu quality', version, schemaVersion: 1});
  }
  if (action==='remediate') {
    const {runRemediation}=await import('./remediate.mjs');
    return show(await runRemediation(args,center));
  }
  if (action==='service') {
    const {runServiceCommand}=await import('./service.mjs');
    return show(await runServiceCommand(args,center));
  }
  if (!Object.hasOwn(options, action)) throw new Error(usage);
  let {values,tokens} = parseArgs({args, tokens:true, options: Object.fromEntries(options[action].map(key =>
    [key, {type: ['offline','whole-files'].includes(key) ? 'boolean' : 'string'}]))});
  if (tokens.filter(t=>t.name==='kind' || t.name==='round').length > 1) throw new Error('请仅指定一次轮次分类');
  let self;
  if (action === 'self') {
    if (new Set(tokens.map(t=>t.name)).size!==tokens.length) throw new Error('自身采集选项不能重复');
    const {selfInputs} = await import('./self.mjs');
    self = await selfInputs({directory:center,...values});
    values = self.values;
    action = 'collect';
  }
  if (action === 'plan' || action === 'patrol') {
    if (values.previous !== undefined && values.directory !== undefined) throw new Error('请选择对照文件或快照目录');
    const {current,previous,issues} = await comparison(values,{standalone:action === 'plan' && values.directory === undefined});
    if (action === 'plan') return save(values.output,registrationPlan(current,previous));
    const {groups,scope,mode,...result} = registrationPlan(current,previous);
    save(values.output,{...result,mode:'quality-patrol',kind:roundKind(current),issues});
    if (result.patrol.status !== 'steady' || issues.length) process.exitCode = 1;
    return;
  }
  if (action === 'ci-merge') {
    const report = mergeShards(read(values.plan),readFileSync(values.catalog),values.receipts);
    return saveReport(report,values.output);
  }
  if (action === 'mcp') {
    const {serveQuality} = await import('./mcp.mjs');
    return serveQuality(values.directory ?? center);
  }
  if (action === 'business') {
    const records = await readQualityRecords(values.directory ?? center);
    const {current,previous,issues} = await comparison(values,{records});
    const pinned = values.baseline === undefined ? null : normalizeBusinessBaseline(read(values.baseline));
    if (pinned && pinned.repository !== current.catalog.repository) throw new Error('业务基线与项目报告仓库不符');
    const result = businessProtection(current,pinned ? [pinned] : records.businessBaselines,previous,{...values,shadows:records.shadows});
    save(values.output,{...result,...assessmentDigests(current,previous),kind:roundKind(current),issues});
    if (result.risk !== 'none' || issues.length) process.exitCode = 1;
    return;
  }
  if (['sync','onboard'].includes(action) && new Set(tokens.map(t=>t.name)).size!==tokens.length) {
    throw new Error('接入与同步选项不能重复');
  }
  if (action === 'onboard') {
    const {onboard}=await import('./onboard.mjs');
    const plan=await onboard(values);
    if (plan.needsReview) process.exitCode=1;
    return show(plan);
  }
  if (action === 'sync') {
    const {runSync} = await import('./sync.mjs');
    return runSync({directory:center,...values},show);
  }
  if (action === 'mainline') {
    const directory = values.directory ?? center;
    const reference = await refreshMainline({root:realpathSync(values.root ?? '.'),directory});
    if (values.offline) await importRecords({directory,offline:true},console.error);
    if (reference.status !== 'verified') process.exitCode = 1;
    return show(reference);
  }
  if (action === 'overview') {
    const kind = values.kind ?? 'mainline';
    if (!Object.hasOwn(roundLabels,kind)) throw new Error('不支持的轮次分类');
    const records = await readQualityRecords(values.directory ?? center);
    const {projects,shared,missing} = qualityPortfolio(records,kind);
    const tracking = records.work || records.checkouts ? issueTrackingPortfolio(records) : null;
    return show({
      kind, issues:records.issues, monitor:records.monitor, service:records.service, capacity:records.capacity,
      ...(tracking ? {
        freshness: dataFreshness(records),
        developing: [...tracking.developingByRepo.values()].map(e => ({
          repository: e.repository, hasSnapshots: e.hasSnapshots,
          groups: e.groups.map(g => ({title: g.title, issue: g.issue, stage: g.stage, validationStatus: g.validationStatus, prs: g.prs, branchCount: g.branchCount})),
        })),
        pendingReviews: tracking.triage.pendingReviews.map(g => ({repository: g.repository, title: g.title, issue: g.issue, status: g.status, verifiedCount: g.verifiedCount, totalPrs: g.totalPrs})),
        localMainlines: tracking.localMainlines.map(({matchedTest, ...row}) => ({...row, matchedRunId: matchedTest?.snapshot.runId ?? null})),
      } : {}),
      shared, missing,
      projects:projects.map(({snapshot,audit,patrol,mainline,counts}) => ({
        repository:snapshot.catalog.repository,runId:snapshot.runId,headSha:snapshot.headSha,
        kind:roundKind(snapshot),branch:snapshot.round?.branch,mainline,counts,delivery:deliveryFor(snapshot,records),
        startedAt:snapshot.startedAt,business:businessSummary(snapshot,records),components:snapshot.catalog.components.length,cases:snapshot.catalog.cases.length,audit,patrol,
      })),
    });
  }
  if (action === 'publish') return importRecords({directory: center, ...values});
  if (action === 'impact') return impact(values);

  const root = realpathSync(values.root ?? '.');
  const revision = checkout(root);
  const file = values.catalog ?? path.join(root, '.xieshu/quality/project.json');
  if (action === 'ci-plan') {
    if (values.pr !== undefined && (!values.delivery || !/^[1-9]\d*$/.test(values.pr))) throw new Error('请提供交付原件和有效 PR 编号');
    if (values.delivery !== undefined) {
      const receipt = read(values.delivery);
      if (values.pr !== undefined && receipt.pr !== undefined && receipt.pr !== Number(values.pr)) throw new Error('交付原件 PR 编号不符');
      values.delivery = {...receipt,...(values.pr !== undefined && {pr:Number(values.pr)})};
    }
    const plan = ciPlan(values,readFileSync(file),revision);
    verifyDeliveryCheckout(root,plan);
    return save(values.output,plan);
  }
  if (action === 'discover') {
    const adapter = adapterOf(root, values.adapter);
    const found = await discover({root, adapter});
    const plan = scanProject(root, adapter);
    const guidance = plan.templates.map(id => ({id, action:templates[id]}));
    return save(values.output, {...revision, adapter, ...found, plan:{...plan, guidance}});
  }
  if (action === 'init') {
    const template = values.template && read(values.template);
    const adapter = adapterOf(root, values.adapter ?? template?.adapter);
    const catalog = template ? {...template, adapter} : {schemaVersion: 1, repository: revision.repository,
      sourceSha: revision.headSha, adapter, components: [], behaviors: [], cases: []};
    if (values.templates !== undefined || !template) {
      const selected = values.templates?.split(',').map(name => name.trim()) ?? scanProject(root, adapter).templates;
      catalog.quality = {...catalog.quality,templates:selected};
    }
    if (catalog.sourceSha === '0'.repeat(40)) catalog.sourceSha = revision.headSha;
    inspect(root, catalog, adapter, revision);
    if (!values.catalog) defaultDirectory(root);
    save(file, catalog);
    return show({file, repository: catalog.repository, adapter, cases: catalog.cases.length});
  }
  const bytes = readFileSync(file);
  const catalog = JSON.parse(bytes);
  const adapter = adapterOf(root, catalog.adapter);
  const diagnostic = inspect(root, catalog, adapter, revision);
  if (action === 'enroll') {
    if (!values.output) throw new Error('请指定本地新文件 --output');
    if (values.review !== undefined && values.rules !== undefined) throw new Error('登记草案和项目规则只能指定一项');
    const input = values.review ?? values.rules;
    const selection = input === undefined ? undefined : read(input);
    const {tests,truncated} = scanProject(root,adapter);
    const {inventory,candidates} = await registrationInventory({root,adapter,catalog,tests});
    const incomplete = truncated || inventory.truncated;
    const draft = registrationDraft({catalog,bytes,adapter,revision,candidates,incomplete});
    let result = draft;
    if (values.review !== undefined) result = registerDraft(catalog,draft,selection);
    if (values.rules !== undefined) result = registerRules(catalog,draft,selection);
    if (result !== draft) inspect(root,result,adapter,revision);
    const after = checkout(root);
    if (!bytes.equals(readFileSync(file)) || Object.keys(revision).some(k => after[k] !== revision[k])) {
      throw new Error('盘点期间检出或清单发生变化，请重新登记');
    }
    if (result === draft) {
      writeFileSync(values.output,JSON.stringify(draft,null,2) + '\n',{flag:'wx',mode:0o600});
    } else {
      verifyRegistrationFiles(root,candidates,result.cases.slice(catalog.cases.length));
      save(values.output,result);
    }
    const testFiles = tests.length, scannedFiles = inventory.files.length;
    show({...revision,adapter,incomplete,testFiles,scannedFiles,unscannedFiles:testFiles - scannedFiles,candidates:candidates.length,
      ambiguous:candidates.filter(c => c.occurrences > 1).length,added:result === draft ? 0 : result.cases.length - catalog.cases.length});
    if (incomplete) process.exitCode = 1;
    return;
  }
  const {repository, headSha} = revision;
  const model = architecture(root, repository, headSha, catalog.components);
  const observed = adapter === 'node' && !repository.startsWith('local/')
    ? readDependencies(root, repository, headSha) : (await discover({root, adapter, dependenciesOnly:true})).dependencies;
  const known = new Set(model.nodes.map(item => item.id));
  const linked = mergeDependencies(observed.map(item =>
    ({...item, componentIds: item.componentIds.filter(id => known.has(id))})), catalog.dependencies, adapter);
  const {sources,tests,components,assemblies,truncated} = scanProject(root, adapter);
  const testSelectors = await selectorInventory({root,adapter,catalog,tests});
  const paths = new Set([...(catalog.quality?.rules ?? []), ...[catalog.quality?.baseline].filter(Boolean),
    ...[...(catalog.contracts ?? []), ...(catalog.assemblies ?? [])].flatMap(row => row.paths ?? [])]);
  const governance = governanceOf({
    scan:{sources,tests,sourceCount:sources.length,testCount:tests.length,truncated,components,assemblies,testSelectors},
    tracked:trackedFiles(root, headSha, paths), observations:values.observations ? read(values.observations) : undefined,
  },catalog,headSha);
  const review = audit => Boolean(catalog.quality && audit.findings.length);
  if (action === 'doctor') {
    const audit = auditProject({catalog, architecture:model, governance, ...linked, ...revision});
    const needsReview = diagnostic.needsReview || review(audit);
    show({...diagnostic, needsReview, audit, scan:governance.scan});
    if (needsReview) process.exitCode = 1;
    return;
  }
  if (!catalog.cases.length) throw new Error('未登记用例，请先按 discover 建议补充清单');
  if (values.output && existsSync(values.output)) throw new Error('输出文件已存在，保留原始证据');
  const startedAt = new Date().toISOString();
  const inCI = Object.hasOwn(values,'ci-plan') || Object.hasOwn(values,'shard');
  if (inCI && (!values['ci-plan']?.trim() || !/^[1-9]\d*$/.test(values.shard))) {
    throw new Error('CI 计划和正整数分片号须同时指定');
  }
  if (inCI && values.round !== undefined) throw new Error('CI 分片的轮次类型由计划决定，不能指定 --round');
  const binding = inCI ? bindPlan(read(values['ci-plan']),bytes,revision,values.shard) : null;
  if (binding) verifyDeliveryCheckout(root,binding.plan);
  const selected = {...catalog, cases:catalog.cases.filter(c => localCase(c) &&
    (!binding || binding.files.includes(c.file)))};
  const wholeFiles = values['whole-files'] === true;
  if (wholeFiles) {
    if (inCI) throw new Error('整文件复测不能改变 CI 计划');
    const files = new Set(selected.cases.map(row => row.file));
    if (catalog.cases.some(row => files.has(row.file) && !localCase(row))) {
      throw new Error('整文件复测不得包含非本地层级用例，请分离专项测试文件');
    }
  }
  const runId = binding?.plan.run ?? randomUUID();
  const observation = values.interfaces ? read(values.interfaces) : null;
  const directory = values.directory ?? center;
  if (values.jobs !== undefined && (adapter !== 'node' || !/^[1-8]$/.test(values.jobs))) {
    throw new Error('仅 Node 采集支持 --jobs，取值为 1 至 8');
  }
  const round = binding ? undefined : self?.reference ?? await beginRound(root,revision,values.round,directory);
  let result;
  try {
    result = self ? await (await import('./self.mjs')).collectSelf(root,catalog) :
      await collect({root, catalog:selected, adapter, wholeFiles, jobs:Number(values.jobs ?? 1)});
  } finally {
    if (round?.kind === 'mainline') await finishRound(root,revision,round,directory);
  }
  const {files, runtime} = result;
  const after = checkout(root);
  const checkoutChanged = Object.keys(revision).some(key => revision[key] !== after[key]) || !bytes.equals(readFileSync(file));
  if (self && checkoutChanged) throw new Error('协枢采集期间检出或清单发生变化');
  const report = normalizeSnapshot({schemaVersion: 1, mode: 'project-report', headSha,
    runId, round, startedAt, dirty: revision.dirty, checkoutChanged, catalog, files, runtime,
    catalogDigest: createHash('sha256').update(bytes).digest('hex'), node: process.version,
    observation, governance, ...linked, architecture: model});
  if (binding) {
    save(values.output,shardReceipt(binding,report));
    if (files.some(file => !file.success || file.results.some(r => r.status !== 'pass'))) process.exitCode = 1;
    return;
  }
  saveReport(report,values.output,diagnostic.missing);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.cmd ? '请核对 Git 仓库、提交和检出权限' : error.message);
  process.exitCode = 2;
}
