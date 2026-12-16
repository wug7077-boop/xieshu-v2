import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as same, parseArgs } from 'node:util';
import { normalizeSnapshot } from '@xieshu-v2/quality-center/records';
import { checkout, trackedFiles } from './checkout.mjs';

// The reviewed Git blob contains the two-page update, HTTP 409 and read-back
// assertions as well as the helper that verifies the response status. A title
// alone (or a working-tree edit) cannot establish that the assertions remain.
export const packedFile = 'e2e/specs/03-environment-presets.spec.mjs';
const reviewed = '2e93d6c7b17e27d842785c7fa794d0af844f6bd0';
export function packedCase(blob) {
  if (blob === reviewed) return {
    id:'preset.late-update.packed', behaviorIds:['preset.late-update'], level:'L2', file:packedFile,
    name:'另一页先保存时，旧修订返回 409 并保留浏览器草稿 @packed @cross-page',
  };
}

const repository = 'wug7077-boop/dsh-tunnel-view';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const packedId = value => typeof value === 'string' && /^\d{8}T\d{6}Z-packed$/.test(value);
function check(condition, source) {
  if (!condition) throw new Error('无法核实隧道实包证据 · ' + source);
}

function checkRun(report, {headSha,version,node,packedRun,titles,testBytes}) {
  const {protocol,runId,mode,grep,specs,candidate,missing,failures,exitCode,startedAt,finishedAt,
    tests,sandbox,environment,isolation} = report;
  check(protocol === 'dsh-tunnel-view-e2e-report-v1' && packedId(runId) && runId === packedRun &&
    mode === 'packed' && grep === '@packed' && same(specs,['03-environment-presets']) &&
    candidate?.commit === headSha && same(candidate.changes,[]) && same(missing,[]) &&
    'v' + environment?.['Node 24 及以上'] === node, '版本、环境或运行号');
  const source = sandbox?.tarballs?.main;
  check(source?.file === 'dsh-tunnel-view-' + version + '.tgz' && /^[a-f0-9]{64}$/.test(source.sha256) &&
    sandbox.reclaimed?.rootRemoved === true && sandbox.steps?.length && sandbox.steps.every(step => step.exitCode === 0),
    '安装包、装配或回收');
  for (const profile of ['a','b','c-core-first','c-assets-first']) {
    const state = sandbox.hosts?.[profile]?.reclaim;
    check(state?.groupGone === true && state.closed === true && state.portReleased === true, '宿主回收');
  }
  for (const key of ['dsh-tunnel-view-data','.dsh/profiles']) {
    const entry = isolation?.[key];
    check(entry?.unchanged === true && same(entry.changed,[]) && same(entry.removed,[]), '调用者目录隔离');
  }
  check(same(failures,[]) && exitCode === 0, '实包运行未成功结束');
  check(stamp(startedAt) && stamp(finishedAt) && stamp(tests?.startedAt) &&
    startedAt <= tests.startedAt && tests.startedAt < finishedAt && tests.status === 'passed' &&
    same(tests,JSON.parse(testBytes)), '实包报告与逐例回执');
  const rows = tests.tests;
  check(Array.isArray(rows) && same(rows.map(t => t.title).sort(),titles.toSorted()) &&
    rows.every(t => 'e2e/' + t.file === packedFile && t.selected === true && t.status === 'passed' &&
      Number.isFinite(t.durationMs) && t.durationMs >= 0 && same(t.errors,[])), '测试文件、用例全集或执行结果');
  const selected = rows.filter(t => t.title === packedCase(reviewed).name);
  const network = selected[0]?.network;
  check(selected.length === 1 && network?.expectedRejections?.some(item => item.method === 'POST' &&
    item.path === '/twin/api/environment-presets/save' && item.status === 409) &&
    ['unexpectedResponses','failedRequests','pageErrors','consoleErrors'].every(key => same(network[key],[])),
    '旧修订冲突的 HTTP 409 记录');
  return selected[0].durationMs;
}

// The repository and expected selectors are supplied by the clean checkout,
// not recovered from the two receipts. Never copy browser logs or payloads.
export function combineTunnel({revision,catalogBytes,titles,localBytes,packedBytes,testBytes,localRun,packedRun}) {
  const catalog = JSON.parse(catalogBytes), raw = JSON.parse(localBytes), report = JSON.parse(packedBytes);
  const target = packedCase(reviewed), {headSha} = revision;
  const external = catalog.cases.filter(c => c.level === 'L2' || c.level === 'L3');
  check(revision.repository === repository && !revision.dirty && catalog.repository === repository &&
    catalog.sourceSha === headSha && same(external,[target]), '仓库、提交和实包用例');
  const local = normalizeSnapshot(raw);
  check(local.mode === 'project-report' && raw.ci === undefined && raw.packed === undefined &&
    local.headSha === headSha && !local.dirty && !local.checkoutChanged && local.runId === localRun &&
    local.catalogDigest === hash(catalogBytes) && same(local.catalog,normalizeSnapshot({...local,catalog}).catalog),
    '本地清单和采集轮次');
  const localIds = catalog.cases.filter(c => c.level === 'L0' || c.level === 'L1').map(c => c.id);
  const results = local.files.flatMap(file => file.results);
  const {summary} = raw;
  check(summary?.repository === repository && summary.headSha === headSha && summary.runId === localRun &&
    summary.requested === catalog.cases.length && summary.passed === localIds.length, '本地汇总与逐例回执');
  check(localIds.length && same(summary.execution?.localIds,localIds) &&
    same(summary.execution.externalIds,[target.id]) && same(results.map(r=>r.id).sort(),localIds.toSorted()) &&
    local.files.every(f => f.success && f.results.length) && results.every(r => r.status === 'pass'), '本地逐例结果');
  const durationMs = checkRun(report,{headSha,version:catalog.version,node:local.node,packedRun,titles,testBytes});
  const packed = {repository,headSha,caseId:target.id,localRunId:localRun,localStartedAt:local.startedAt,
    localDigest:hash(localBytes),packedRunId:packedRun,packedStartedAt:report.startedAt,packedFinishedAt:report.finishedAt,
    packedDigest:hash(packedBytes),packageDigest:report.sandbox.tarballs.main.sha256};
  const file = {file:packedFile,success:true,results:[{id:target.id,status:'pass',durationMs}]};
  // Combining two observations is a fresh diagnostic, not a second remote
  // HEAD verification. Never inherit the local run's mainline designation.
  return normalizeSnapshot({...local,round:{kind:'experiment'},runId:randomUUID(),
    startedAt:new Date().toISOString(),packed,files:[...local.files,file]});
}

function bytes(file) {
  const stat = lstatSync(file);
  check(stat.isFile() && stat.size <= 4 * 2 ** 20 && realpathSync(file) === resolve(file), '回执路径或大小');
  return readFileSync(file);
}

if (import.meta.main) {
  try {
    const {values} = parseArgs({options:Object.fromEntries(
      ['root','local','local-run','packed-run','output'].map(name => [name,{type:'string'}]))});
    const packedRun = values['packed-run'], localRun = values['local-run'];
    check(values.root && values.local && values.output && localRun && packedId(packedRun),
      '请提供 --root、--local、--local-run、--packed-run 和 --output');
    const root = realpathSync(values.root);
    const revision = checkout(root);
    check(revision.repository === repository && !revision.dirty &&
      trackedFiles(root,revision.headSha,new Set([packedFile]))[0]?.blob === reviewed, '未核实的实包断言版本或检出');
    const spec = execFileSync('git',['--no-replace-objects','cat-file','blob',reviewed],
      {cwd:root,encoding:'utf8',env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1'}});
    const titles = [...spec.matchAll(/^test\('([^']+)'\s*,/gm)].map(m => m[1]);
    const catalogBytes = execFileSync(process.execPath,[join(import.meta.dirname,'tunnel-sample.mjs'),'--root',root]);
    const folder = join(root,'e2e/artifacts',packedRun);
    const result = combineTunnel({revision,catalogBytes,titles,localRun,packedRun,localBytes:bytes(values.local),
      packedBytes:bytes(join(folder,'report.json')),testBytes:bytes(join(folder,'tests.json'))});
    check(result.packed && same(revision,checkout(root)), '合成记录缺少来源或读取期间检出发生变化');
    writeFileSync(values.output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
    console.log(JSON.stringify({runId:result.runId,packed:result.packed},null,2));
  } catch (error) {
    console.error(error.message);
    process.exitCode=2;
  }
}
