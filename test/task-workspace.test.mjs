import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { handleOrchestratorHttp } from '../src/control/orchestrator/http.mjs';

const board = readFileSync(new URL('../packages/orchestration-board/client/board.js',import.meta.url),'utf8');
const revision = 'd'.repeat(64);
const sha = 'a'.repeat(40);
const repository = 'demo/report';
const card = {revision, title:'超时后避免重复导出', goal:'同一次重试仅生成一份', scope:'仅改服务端', excluded:'不改前端',
  acceptance:'AC1: 每次仅一份\nAC2: 主动点击允许再次导出', acceptanceItems:{AC1:'每次仅一份', AC2:'主动点击允许再次导出'}};
const approval = {card,revision,issue:42,repository};
function fixture() {
  const run = {runId:'r',flowType:'single-pr-delivery',repository,status:'waiting',context:{
    issue:42,title:'Issue #42',sha,pr:12,delivery:{workflowId:'wf',agreement:{revision,criteria:['AC1','AC2']}},
  }};
  const wait = {waitId:'w',runId:'r',status:'open',kind:'approval',binding:{repository,sha,pr:12},
    card:{title:'合并 PR',summary:'独立审查通过',actions:[{id:'approve',label:'批准合并'}]}};
  return {rootRunId:'r',target:run,runs:[run],stepsByRun:{r:[]},waitsByRun:{r:[wait]},
    locks:[],sessions:[],artifacts:[],events:[]};
}

test('任务投影只发送固定版本和验收编号，不返回工单正文、作者私有报告或伪造摘要', async () => {
  const view = fixture();
  const delivery = view.target.context.delivery;
  delivery.reviewCard = card;
  delivery.candidateEvidence = {sha,text:'私有作者报告'};
  delivery.agreement = {revision:'伪造摘要'};
  let body;
  await handleOrchestratorHttp({
    req:{method:'GET'},res:{writeHead(){},end(json){body=json;}},pathname:'/api/runs/r',query:{},
    store:{runTreeView:()=>view},grant:{role:'workbench',scopes:[{repository}]},
  });
  const data = JSON.parse(body);
  assert.deepEqual(data.target.context.delivery.agreement,{revision,criteria:['AC1','AC2']});
  assert.doesNotMatch(body,/伪造摘要|私有作者报告|仅改服务端|不改前端|主动点击|reviewCard|candidateEvidence/);
  assert.equal(delivery.reviewCard,card);
});

function element() {
  return {
    children:[],append(child){this.children.push(child);},replaceChildren(...items){this.children=items;},
    setAttribute(){},addEventListener(name,fn){this[name]=fn;},setCustomValidity(){},
  };
}
const content = node => [node.textContent,...node.children.map(content)].filter(Boolean).join(' ');
async function open(view,{receipt=approval,hash='#run=r&wait=w',write}={}) {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id,element());
    return nodes.get(id);
  };
  const dialog = $('#action-dialog');
  dialog.showModal = () => {dialog.open=true;};
  let refresh;
  const writes = [];
  runInNewContext(board,{
    document:{querySelector:$,createElement:element},location:{hash},
    workbench:{selected:()=>repository,has:page=>page==='issues',href:page=>'/' + page},
    setInterval(fn){refresh=fn;},
    async fetch(url,opts={}) {
      if (url==='/xieshu/projects/api/projects') {
        assert.deepEqual(JSON.parse(opts.body),{action:'issue-readback',repository,issue:42});
        return {ok:true,json:async()=>receipt};
      }
      if (opts.method === 'POST') {
        const payload = JSON.parse(opts.body);
        writes.push({url,payload});
        return write?.(payload) ?? {ok:true,json:async()=>({})};
      }
      return {ok:true,json:async()=>url.includes('rootOnly') ? {runs:view.runs,openWaits:view.waitsByRun.r} : view};
    },
  });
  await setImmediate();
  const confirm = () => {dialog.open=false;dialog.returnValue='confirmed';dialog.close();};
  return {$,writes,confirm,refresh:async()=>{refresh();await setImmediate();}};
}

test('任务详情核对仓库、工单和版本，缺失的第二项证据不能被首项通过覆盖', async () => {
  const view = fixture();
  view.artifacts.push({runId:'r',kind:'review',payload:{sha,status:'pass',checks:[{criterion:'AC1',evidence:'第一条结果',result:'pass'}]}});
  const {$} = await open(view);
  assert.match(content($('#detail-agreement')),/仅改服务端.*不改前端.*第一条结果.*AC2.*待核实.*主动点击.*缺少逐项结论/);
  assert.doesNotMatch(content($('#detail-waits')),/审查通过/);
  for (const receipt of [{...approval,repository:'other/repo'},{...approval,issue:12},
    {...approval,revision:'0'.repeat(64)},{...approval,card:{...card,revision:'0'.repeat(64)}}]) {
    const stale = await open(view,{receipt});
    const text = content(stale.$('#detail-agreement'));
    assert.match(text,/不一致/);
    assert.doesNotMatch(text,/仅改服务端|主动点击/);
  }
});

test('旧通知不能误办另一事项，候选变化后隐藏原合并按钮',async()=>{
  const view = fixture();
  const stale = await open(view,{hash:'#run=r&wait=expired'});
  assert.match(content(stale.$('#detail-waits')),/已失效/);
  assert.doesNotMatch(content(stale.$('#detail-waits')),/批准合并/);
  view.target.context.sha='b'.repeat(40);
  const drift = await open(view);
  assert.match(content(drift.$('#detail-waits')),/候选不一致/);
  assert.doesNotMatch(content(drift.$('#detail-waits')),/批准合并/);
  assert.equal(stale.writes.length+drift.writes.length,0);
});

test('交接确认保留原会话及工单版本。回执丢失时回读决定号，无重复发送',async()=>{
  const view = fixture();
  const wait = view.waitsByRun.r[0];
  wait.kind='user_input';
  wait.stepId='coding';
  wait.binding={repository,sessionId:'old',runId:'r',revision};
  wait.card={blockerType:'handoff',title:'执行交接',actions:[{id:'handoff',label:'核对并交接'}]};
  const {$,confirm,writes,refresh} = await open(view,{write(payload) {
    Object.assign(wait,{status:'resolved',resolution:payload});
    throw Error('connection lost');
  }});
  const action = $('#detail-waits').children[0].children.at(-1).children[0];
  const result = action.click();
  $('#target-agent').value='codex';
  await refresh();
  assert.equal($('#target-agent').value,'codex');
  assert.equal(writes.length,0);
  confirm();
  await result;
  const {decisionId,...fields} = writes[0].payload;
  assert.deepEqual(fields,{...wait.binding,action:'handoff',targetAgent:'codex'});
  assert.equal(writes[0].url,'api/orchestrator/waits/w/resolve');
  assert.ok(content($('#decision-receipts')).includes(decisionId));
  $('#tab-delivery').click();
  await refresh();
  assert.equal($('#receipts').hidden,false);
  assert.equal(writes.length,1);
  assert.match(content($('#detail-history')),/核对并交接/);
});

test('同一候选的 PR 合入回执与环境生效分别取证，历史回执不能证明新版本',async()=>{
  const view = fixture();
  const mergeSha='c'.repeat(40);
  view.target.context.mergeSha=mergeSha;
  view.artifacts.push({kind:'data',runId:'r',name:'merge_receipt',payload:{repository,pr:12,sha,mergeSha}});
  const {$,refresh}=await open(view);
  assert.match(content($('#detail-delivery')),/已合入.*不包含环境验收/);
  view.target.context.sha='b'.repeat(40);
  await refresh();
  assert.doesNotMatch(content($('#detail-delivery')),/已合入/);
});
