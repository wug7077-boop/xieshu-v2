// Runs only inside the baseline's private network namespace. Exercise the real
// task CLI, daemon and SQLite kernel with local Git and inert external adapters.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {networkInterfaces} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const [product, evidenceDir] = process.argv.slice(2);
const workbenchPort = 4328;

async function checkWorkbenchAbsent() {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], '需要只有回环网卡的私有网络命名空间');
  const socketPort = ':' + workbenchPort.toString(16).toUpperCase();
  for (const family of ['tcp', 'tcp6']) {
    const contents = await readFile(path.join('/proc/net', family), 'utf8').catch(error => {
      if (family === 'tcp6' && error.code === 'ENOENT') return '';
      throw error;
    });
    assert.equal(contents.split('\n').some(line => {
      const [, local, , state] = line.trim().split(/\s+/);
      return state === '0A' && local.endsWith(socketPort);
    }), false, '私有网络命名空间的 4328 端口有监听者');
  }
}

await checkWorkbenchAbsent();
await mkdir(evidenceDir);
const load = name => import(pathToFileURL(path.join(product, 'src/control', name + '.mjs')).href);
const {startXieshuDaemon} = await load('orchestrator/daemon');
const {createOrcaSessionAdapter, createGitHubDeliveryAdapter} = await load('orchestrator/index');
const {grantAccess} = await load('communication-access');
const repository = 'example/intake';
const filename = path.join(evidenceDir, 'registry.sqlite');
const env = {...process.env, XIESHU_PROJECT_STATE: filename, XIESHU_REPOSITORY: repository,
  XIESHU_COMMUNICATION_HOME: path.join(evidenceDir,'communication')};
const git = async (cwd,...args) => (await exec('git',args,{cwd})).stdout.trim();
const revision = await git(product, 'rev-parse','HEAD');
const remote = path.join(evidenceDir,'remote.git');
const tree = path.join(evidenceDir,'coder');
await git(evidenceDir,'init','--bare','-q',remote);
await git(evidenceDir,'init','-q','-b','main',tree);
const commit = async title => git(tree,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm',title,'--allow-empty');
await commit('base');
const base = await git(tree,'rev-parse','HEAD');
await git(tree,'push','-q',remote,'HEAD:refs/heads/main');
await git(tree,'switch','-qc','candidate');
await commit('candidate');
const head = await git(tree,'rev-parse','HEAD');
let sessions = 0, reviews = 0, createPullRequests = 0, checks = 0;
const orca = createOrcaSessionAdapter({transport:{
  async spawnSession({role}) {
    if (role === 'coder') sessions++;
    else { assert.equal(role,'reviewer'); reviews++; }
    return {sessionId:'fixture-'+role,worktreePath:tree,branch:'candidate'};
  },
  async observeSession({role}) {
    return role === 'coder' ? {state:'candidate',sha:head}
      : {state:'review-done',reportId:'fixture-review',findings:[],summary:'reviewed'};
  },
  async releaseSession() {return {ok:true};},
}});
const github = createGitHubDeliveryAdapter({client:{
  async readBaseSha() {return base;},
  async checkPathPolicy() {return {ok:true};},
  async pushBranch({sha}) {
    assert.equal(sha,head);
    await git(tree,'push','-q',remote,sha+':refs/heads/candidate');
    return {head:await git(remote,'rev-parse','refs/heads/candidate')};
  },
  async findOpenPullRequest() {return null;},
  async createPullRequest({sha}) {
    assert.equal(sha,await git(remote,'rev-parse','refs/heads/candidate'));
    createPullRequests++;
    return {pr:42,head:sha,url:'https://github.com/example/intake/pull/42'};
  },
  async getPullRequest() {return {pr:42,state:'open',merged:false,head};},
  async readChecks({sha,pr}) {
    assert.equal(sha,head);assert.equal(pr,42);checks++;
    return {status:'pending'};
  },
}});
const daemon = await startXieshuDaemon({filename,port:0,adapters:{orca,github},startScheduler:false,wake:false});
let report;
try {
  daemon.store.put({profile:{repository},state:'active'});
  grantAccess(daemon.store,{role:'operator',repository:'global',api:daemon.url,env});
  const {stdout} = await exec('npm',['run','--silent','task','--','--issue','17'],
    {cwd:product,env:{...env,XIESHU_DAEMON_API:daemon.url},timeout:30000});
  const {run} = JSON.parse(stdout);
  assert.equal(run.externalRef,'issue:17');
  const store = daemon.store.orchestrator;
  for (let i=0; i<100 && !checks; i++) {
    await daemon.orchestrator.tick();
    if (!checks) await wait(100);
  }
  const current = store.getRun(run.runId);
  const creates = store.listRuns({repository}).length;
  assert.deepEqual([creates,sessions,reviews,createPullRequests,checks],[1,1,1,1,1], JSON.stringify(current.error));
  assert.equal(current.context.pr,42);
  assert.equal(current.context.sha,head);
  assert.equal(current.status,'waiting');
  const check = store.getSteps(run.runId).find(step=>step.stepId==='checking_ci');
  assert.equal(check.status,'pending');
  assert.ok(check.nextRetryAt);
  report = {status:'passed',issue:17,controllerCommit:revision,phaseAfterPublication:check.stepId.replace('_','-'),
    creates,sessions,reviews,createPullRequests,checks};
  await writeFile(path.join(evidenceDir,'report.json'),JSON.stringify(report),{flag:'wx'});
} finally { await daemon.close(); }
await checkWorkbenchAbsent();
console.log(JSON.stringify({
  ...report, network:'private-loopback',workbenchPort,listener:'absent-before-and-after',
  entry:'npm run task -- --issue 17',adapters:['Orca fixture','GitHub fixture','local Git remote'],
  kernel:'xieshu-daemon',revision,evidenceDir,
}));
