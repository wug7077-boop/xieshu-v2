// Local diagnostics only. The selected tests exercise real implementations in
// disposable archives with injected transports. Never publish a mutated run.
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {devNull, tmpdir} from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import {archiveModules, linkArchiveModules} from './archive-dependencies.mjs';
import {businessDiagnostic} from './business-diagnostic.mjs';
import {checkout} from './checkout.mjs';

const root = path.resolve(import.meta.dirname,'../..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const xieshuSha = 'e21a0d203a9e25e4df98edda73143e3a1da584ab';
const tunnelSha = '972ca3618abd3333549865ea14f8a52d4dc1a9af';

const wake = {
  caseId:'wake.disconnect', behaviorId:'sender.reconnect', componentId:'wakegw',
  target:'src/control/wake-gateway.mjs',
  mutation:'终端恢复后，向模拟的 Orca 发送端重复投递同一条唤醒通知。',
  difference:{actual:['term_replacement','term_replacement'],expected:['term_replacement']},
  selector:{file:'test/communication-message-wake.test.mjs',
    name:'#309 a mid-cycle terminal loss clears health and defers delivery until recovery'},
  testDigest:'90223ba2ced5944eb38d3d705a03765492f47cdcc92703d13abc57fb4df4f120',
  site:'receipt = await transport.send(first.sessionId, reserved.mail);',
  inject:(mark,site) => mark + '; await transport.send(first.sessionId, reserved.mail); ' + site,
  assertion:'assert.deepEqual(sends, [handle]);',
  relaxed:'assert.ok(sends.includes(handle));',
  weak:true,
};
const drain = {
  caseId:'drain.recover.container.contract', behaviorId:'drain.recover.container', componentId:'dbMain',
  target:'src/control/project-admission.mjs',
  mutation:'恢复容器排空前的任务预留时，把原工单标题换成另一张工单的标题。',
  difference:{actual:'Issue 307',expected:'Issue 306'},
  selector:{file:'test/lifecycle-drain.test.mjs',
    name:'draining container recovers the original intake reservation and rejects a new operation key'},
  testDigest:'76e70b08ccd2311bc5d07e9b0f72395c4aa6ddba467398e76ea8c39cc8852aac',
  site:'issueTitle: observed.title',
  inject:mark => "issueTitle: (" + mark + ", 'Issue 307')",
};
const tunnel = {
  caseId:'preset.concurrent-save', behaviorId:'preset.concurrent', componentId:'environment',
  target:'dist/plugins/environment/environment-store.js',
  mutation:'在预设存储层把同一修订并发保存冲突的状态码从 409 改为 400。',
  difference:{actual:400,expected:409},
  selector:{file:'test/environment-editor.test.js',
    name:'预设编辑保持源快照，连续保存和复制按修订约束'},
  testDigest:'51c9ffbd4d9f71b6e648889f65321fd725c06849d0869204b24aaa97c17248a7',
  site:"new HttpDomainError(409, '预设修订已更新，请刷新后重试。')",
  inject:(mark,site) => site.replace('409','(' + mark + ', 400)'),
  assertion:'assert.equal(simultaneous[1].reason.status, 409)',
  relaxed:'assert.ok(simultaneous[1].reason.status >= 400)',
  weak:true,
};

function trialVerdict({caseId,behaviorId,componentId,file,name,control,trigger,restored,weak}) {
  const rule = [wake,drain,tunnel].find(row => row.caseId === caseId);
  if (!rule || rule.behaviorId !== behaviorId || rule.componentId !== componentId ||
      rule.selector.file !== file || rule.selector.name !== name) return 'unavailable';
  const rows = [control,trigger,restored,...(rule.weak ? [weak] : [])];
  const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (rows.some(row => !row?.runId || row.status === 'unavailable' ||
      !hash(row.testDigest) || !hash(row.implementationDigest)) ||
      new Set(rows.map(row => row.runId)).size !== rows.length) return 'unavailable';
  const passed = row => row.status === 'passed' && row.exitCode === 0 && row.hits === 0;
  const hit = row => Number.isSafeInteger(row.hits) && row.hits > 0;
  const reproduced = passed(control) && passed(restored) &&
    trigger.status === 'detected' && trigger.exitCode === 1 && hit(trigger) &&
    isDeepStrictEqual(trigger.difference,rule.difference) &&
    control.testDigest === trigger.testDigest && control.testDigest === restored.testDigest &&
    control.implementationDigest === restored.implementationDigest &&
    control.implementationDigest !== trigger.implementationDigest &&
    (!rule.weak || (weak.status === 'survived' && weak.exitCode === 0 && hit(weak) &&
      weak.implementationDigest === trigger.implementationDigest && weak.testDigest !== trigger.testDigest));
  return reproduced ? 'reproduced' : 'mismatch';
}

export function assessBusinessCheck(baseline,trial) {
  const check = {...trial,verdict:trialVerdict(trial)};
  check.diagnostic = businessDiagnostic(baseline,check);
  if (check.verdict === 'reproduced' && check.diagnostic.risk !== 'high') check.verdict = 'mismatch';
  return check;
}

// Match only the exact registered top-level event and known assertion values.
// A crashing runner, skipped case or unrelated failure is never a detection.
export function businessEvent(caseId,receipt,exitCode,hits) {
  const rule = [wake,drain,tunnel].find(row => row.caseId === caseId);
  const event = receipt?.events?.[0];
  const unavailable = {status:'unavailable'};
  if (!rule || !event || receipt.environmentError || receipt.events.length !== 1 ||
      receipt.summary?.counts?.tests !== 1 || event.file !== rule.selector.file ||
      event.name !== rule.selector.name || event.kind !== 'test' || event.nesting !== 0) return unavailable;
  if (exitCode === 0 && receipt.summary.success === true && event.status === 'pass') return {status:'passed'};
  const error = event.reason;
  if (exitCode === 1 && receipt.summary.success === false && event.status === 'fail' && hits > 0 &&
      error?.code === 'ERR_ASSERTION' && error.operator === (rule === wake ? 'deepStrictEqual' : 'strictEqual') &&
      isDeepStrictEqual(rule.difference,{actual:error.actual,expected:error.expected})) {
    return {status:'detected',difference:rule.difference};
  }
  return unavailable;
}

function execute(dir,rule,implementationDigest,marker) {
  const {file,name} = rule.selector;
  const testDigest = digest(readFileSync(path.join(dir,file)));
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  const result = spawnSync(process.execPath,['--test',
    '--test-reporter=' + new URL('replay-fix.mjs',import.meta.url),
    '--test-name-pattern=^' + RegExp.escape(name) + '$',file],{
    cwd:dir,encoding:'utf8',timeout:60_000,killSignal:'SIGKILL',
    env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,TZ:'UTC'},
  });
  const hits = marker ? readFileSync(marker).length : 0;
  let receipt;
  try { receipt = JSON.parse(result.stdout); } catch { /* Missing a complete receipt. */ }
  const outcome = businessEvent(rule.caseId,receipt,result.status,hits);
  if (marker && outcome.status === 'passed') outcome.status = hits ? 'survived' : 'not-reached';
  if (outcome.status === 'unavailable') {
    outcome.reason = result.signal ? 'interrupted' : !receipt || receipt.environmentError ? 'runner-error'
      : receipt.events?.some(event => event.status === 'fail') ? 'unexpected-failure' : 'incomplete-event';
  }
  return {runId,startedAt,exitCode:result.status,hits,testDigest,implementationDigest,...outcome};
}

function replaceOnce(text,site,change) {
  if (text.indexOf(site) < 0 || text.indexOf(site) !== text.lastIndexOf(site)) throw new Error('site-mismatch');
  return text.replace(site,() => change);
}

function localTrials(dir,rule) {
  const file = path.join(dir,rule.selector.file);
  const target = path.join(dir,rule.target);
  if (realpathSync(file) !== file || realpathSync(target) !== target) throw new Error('invalid-target');
  const test = readFileSync(file,'utf8'), original = readFileSync(target,'utf8');
  const marker = path.join(dir,'.business-hit');
  const mark = "process.getBuiltinModule('node:fs').appendFileSync('.business-hit','x')";
  const modified = replaceOnce(original,rule.site,rule.inject(mark,rule.site));
  const run = mutated => execute(dir,rule,digest(readFileSync(target)),mutated ? marker : undefined);
  const control = run(false);
  let trigger, weak;
  try {
    writeFileSync(target,modified);
    writeFileSync(marker,'',{flag:'wx'});
    trigger = run(true);
    if (rule.weak) {
      writeFileSync(file,replaceOnce(test,rule.assertion,rule.relaxed));
      writeFileSync(marker,'');
      weak = run(true);
    }
  } finally {
    writeFileSync(file,test);
    writeFileSync(target,original);
    rmSync(marker,{force:true});
  }
  return {control,trigger,...(weak ? {weak} : {}),restored:run(false)};
}

function check(dir,rule,baseline) {
  const {caseId,behaviorId,componentId,target,mutation,selector:{file,name}} = rule;
  const result = {behaviorId,caseId,componentId,file,name,target,mutation};
  if (digest(readFileSync(path.join(dir,file))) === rule.testDigest) Object.assign(result,localTrials(dir,rule));
  else result.unavailableAt = 'selector-digest';
  return assessBusinessCheck(baseline,result);
}

const aggregate = rows => rows.some(row => row.verdict === 'unavailable') ? 'unavailable' :
  rows.every(row => row.verdict === 'reproduced') ? 'reproduced' : 'mismatch';

function experiment(source,project,dependencyRoot) {
  const isTunnel = project === 'tunnel';
  const repository = isTunnel ? 'wug7077-boop/dsh-tunnel-view' : 'wug7077-boop/xieshu-v2';
  const report = {repository,source:'local-git-archive',verdict:'unavailable',checks:[],
    scope:isTunnel ? '指定业务基线的 TypeScript 编译产物、实际存储和临时预设文件。未运行打包端或浏览器。'
      : '固定业务基线提交的唤醒网关、任务准入和临时 SQLite。Orca 投递、工单读取和排空探测使用替身。仅用于历史诊断，不能证明当前版本已受保护。'};
  const dir = mkdtempSync(path.join(tmpdir(),'quality-business-'));
  let step = 'checkout';
  try {
    const cwd = realpathSync(source);
    const revision = checkout(cwd);
    if (revision.repository !== repository) throw new Error('wrong-repository');
    const headSha = isTunnel ? tunnelSha : xieshuSha;
    step = 'business-baseline';
    const bytes = readFileSync(new URL('pilots/' + project + '-business.json',import.meta.url));
    const baseline = JSON.parse(bytes);
    if (baseline.repository !== repository || baseline.sourceSha !== headSha) throw new Error('wrong-baseline');
    Object.assign(report,{headSha,checkoutSha:revision.headSha,checkoutDirty:revision.dirty,
      baselineSha:baseline.sourceSha,baselineFileDigest:digest(bytes)});
    const env = {PATH:process.env.PATH,HOME:dir,TMPDIR:dir,TZ:'UTC',GIT_NO_LAZY_FETCH:'1',
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:devNull,GIT_NO_REPLACE_OBJECTS:'1'};
    const options = {cwd:dir,env,timeout:180_000,stdio:'pipe'};
    step = 'archive';
    const archive = path.join(dir,'source.tar');
    execFileSync('git',['archive','--format=tar','--output=' + archive,headSha],{...options,cwd});
    execFileSync('tar',['-xf',archive],options);
    step = 'dependencies';
    const modules = isTunnel ? path.join(cwd,'node_modules') : archiveModules(cwd,dependencyRoot);
    report.dependencies = dependencyRoot === undefined ? 'local-node-modules' : 'archive-node-modules';
    report.lockDigest = digest(readFileSync(path.join(dir,'package-lock.json')));
    report.installedLockDigest = digest(readFileSync(path.join(modules,'.package-lock.json')));
    if (isTunnel) {
      symlinkSync(modules,path.join(dir,'node_modules'),'dir');
      report.compiler = JSON.parse(readFileSync(path.join(modules,'typescript/package.json'))).version;
      step = 'build';
      execFileSync(process.execPath,['node_modules/typescript/bin/tsc','-p','tsconfig.json'],options);
    } else linkArchiveModules(dir,modules);
    for (const rule of isTunnel ? [tunnel] : [wake,drain]) {
      step = rule.caseId;
      report.checks.push(check(dir,rule,baseline));
    }
    report.verdict = aggregate(report.checks);
  } catch {
    report.unavailableAt = step;
  } finally {
    rmSync(dir,{force:true,recursive:true});
  }
  return report;
}

function main() {
  const {values} = parseArgs({options:{'tunnel-root':{type:'string'},'archive-deps-root':{type:'string'}}});
  if (!values['tunnel-root']) throw new Error('请指定可信的隧道仓库 --tunnel-root DIR');
  const report = {schemaVersion:1,mode:'business-experiment',runId:randomUUID(),startedAt:new Date().toISOString(),
    node:process.version,projects:[experiment(root,'xieshu',values['archive-deps-root']),experiment(values['tunnel-root'],'tunnel')]};
  report.verdict = aggregate(report.projects);
  console.log(JSON.stringify(report,null,2));
  process.exitCode = report.verdict === 'reproduced' ? 0 : report.verdict === 'mismatch' ? 1 : 2;
}

if (import.meta.main) {
  try { main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
