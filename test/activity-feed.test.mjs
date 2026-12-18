import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as communication from '@xieshu-v2/communication';
import { openProjectStore } from '../src/control/project-store.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { digest, grantAccess } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';
import { recordInvestigationPreview } from '../src/control/investigation-events.mjs';

const a = 'acme/one', b = 'acme/two';
const sha = '7'.repeat(40);
const privateData = 'REDACTION-CANARY';
async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(),'activity-feed-'));
  const file = path.join(temp,'registry.sqlite');
  const store = openProjectStore(file);
  const writer = openProjectStore(file);
  const now = () => '2026-12-01T00:00:00.000Z';
  const local = communicationService(writer,{now});
  const listener = await listenCommunication(communicationService(store),{port:0,pollIntervalMs:10,heartbeatIntervalMs:100});
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await listener.close();
    writer.close();
    store.close();
    await rm(temp,{recursive:true,force:true});
  });
  for (const repository of [a,b]) writer.put({state:'active',profile:{repository}});
  const bind = (repository, issue) => local.bind({repository,issue,session:randomUUID()});
  const first = bind(a,1), other = bind(b,1), sibling = bind(a,2);
  const start = (thread,runId) => writer.orchestrator.createRun({
    runId,repository:thread.repository,threadId:thread.threadId,externalRef:'issue:' + thread.issue,
    flowType:'single-pr-delivery', context:{issue:thread.issue,title:'任务 ' + runId,
      delivery:{candidateEvidence:{text:privateData},reviewCard:{goal:privateData}}},
  });
  const ask = thread => local.request(thread.threadId,{operationKey:randomUUID(),kind:'clarification',question:'能否保留旧接口？'},
    {role:'agent',session:thread.sessionId});
  const message = (thread,text) => local.message(thread.threadId,{operationKey:randomUUID(),text},
    {role:'source',principal:'local-user'});
  const env = {XIESHU_COMMUNICATION_HOME:temp};
  const grant = (role,repository,extra) => grantAccess(writer,{role,repository,...extra,api:listener.url,env}).file;
  const credentialFile = grant('workbench',a);
  const {token} = JSON.parse(await readFile(credentialFile));
  const headers = {authorization:'Bearer ' + token};
  const url = listener.url + '/v1/activity';
  const api = async (query = '', options = {}) => {
    const res = await fetch(url + query,{headers,...options});
    assert.equal(res.status,200);
    return res.json();
  };
  const plugin = async () => {
    await ctx.plugin(WebServer,{host:'127.0.0.1',port:0});
    const instance = await ctx.plugin(communication,{credentialFile,api:listener.url});
    return {instance,url:ctx.webServer.getOrigin() + '/xieshu/communication/api/activity'};
  };
  return {url,api,plugin,headers,grant,writer,first,sibling,other,local,start,ask,message,key:digest(token)};
}

test('activity merges runs, messages and decisions with stable keyset pages and complete pending work', async t => {
  const f = await fixture(t);
  const {writer,api,first,other} = f;
  f.grant('workbench',b);
  f.start(first,'first');
  f.start(other,'second');
  const binding = {sha,pr:42,repository:a};
  const wait = writer.orchestrator.openWait({runId:'first',stepId:'awaiting_approval',kind:'approval',
    binding,card:{title:'核对 PR #42',actions:[{id:'approve',label:'批准'}],summary:'请确认当前候选',binding:{secret:privateData}}});
  const coding = writer.orchestrator.openWait({runId:'second',stepId:'coding',kind:'user_input',
    binding:{sessionId:privateData,reason:'阻塞原因'},card:{title:'阻塞',actions:[{id:'resume',label:'恢复'}],summary:'阻塞原因'}});
  const asked = f.ask(other);
  for (let i=0;i<15;i++) await f.message(first,'同一时间的消息 ' + i);
  const initial = await api('?limit=1');
  assert.equal(initial.events.length,1);
  assert.equal(initial.open.length,3);
  assert.deepEqual(new Set(initial.open.map(i=>i.kind)),new Set(['approval','user_input','reply']));
  assert.equal(initial.open.find(i=>i.waitId===wait.waitId).title,'核对 PR #42');
  assert.equal(initial.open.find(i=>i.waitId===coding.waitId).blockerType,'blocked');
  const question = initial.open.find(i=>i.requestId);
  assert.equal(question.requestId,asked.request.requestId);
  assert.equal(question.threadId,other.threadId);
  assert.equal(question.sequence,asked.sequence);
  assert.equal(question.issue,1);
  const whole = await api('?limit=100');
  assert.equal(whole.events.length,20);
  assert.equal(new Set(whole.events.map(i=>i.id)).size,whole.events.length);
  assert.equal(JSON.stringify(whole).includes(privateData),false);
  for (const item of initial.open) assert(whole.events.some(row=>row.id===item.id));
  const collected = [...initial.events];
  let {next} = initial;
  while (next) {
    const chunk = await api('?limit=3&before='+encodeURIComponent(next));
    assert.equal(chunk.cursor,initial.cursor);
    collected.push(...chunk.events);
    next = chunk.next;
  }
  assert.deepEqual(collected,whole.events);
  const scoped = await api('?repository=ACME%2Fone');
  assert.equal(scoped.open.length,1);
  assert(scoped.events.every(item=>item.repository===a));
  writer.orchestrator.resolveWait(wait.waitId,{...binding,action:'approve',decisionId:randomUUID()});
  f.local.answer(other.threadId,question.requestId,{operationKey:'answer',answer:{text:'必须保留'}},
    {role:'user',entry:'workbench'});
  const updated = await api();
  assert.notEqual(updated.cursor,initial.cursor);
  assert.deepEqual(updated.open.map(item=>item.waitId),[coding.waitId]);
  for (const type of ['wait.resolved','input.resolved']) assert(updated.events.some(row=>row.eventType===type && row.kind==='decision'));
  assert.equal(updated.events.find(row=>row.id===question.id).status,'closed');
  assert.equal(updated.events.filter(row=>row.eventType==='delivery.changed').length,0);
});

test('审查协议故障在事件流和任务对话保持可见，只能前往原等待处理', async t => {
  const {writer, first, api} = await fixture(t);
  const store = writer.orchestrator;
  const {threadId, issue} = first;
  const context = {issue, sha};
  const {runId} = store.createRun({repository:a,threadId,flowType:'single-pr-delivery',currentStep:'reviewing',status:'waiting',context});
  const kind = 'review_protocol_error';
  const binding = {repository:a,sha,reason:'审查回执无法解析',code:'malformed-report',reportId:privateData,failureCount:2};
  const {waitId} = store.openWait({runId,stepId:'reviewing',kind,binding});
  const service = communicationService(writer,{kernelDecisions:true});
  const actor = {role:'user',entry:'workbench'};
  const view = () => service.view(threadId,actor);
  const before = await api();
  assert.equal(before.open.length,1);
  assert.equal(before.open[0].kind,kind);
  assert.equal(before.open[0].title,'待处理审查协议故障');
  assert.ok(!JSON.stringify(before).includes(privateData));
  assert.equal(view().events.at(-1).delivery.phase,kind+'-opened');
  assert.deepEqual(view().driveState.decision,{runId,waitId,kind:'review-protocol-error',sha});
  assert.equal(view().decisionTarget,'orchestration');
  const agent = {role:'agent',session:first.sessionId};
  assert.equal(service.view(threadId,agent).decisionTarget,undefined);
  service.confirmRead(threadId,view().thread.lastSequence,agent);
  for (const detail of [view(),service.events(threadId,{},actor)]) {
    assert.deepEqual(detail.availableActions,[]);
    assert.equal(detail.decisionTarget,'orchestration');
    assert.equal(detail.driveState.state,'WAITING_HUMAN');
    assert.deepEqual(detail.driveState.waiting,{kind:'review-protocol-error',sha});
    assert.doesNotMatch(detail.driveState.reason,/接受风险|打回返修/);
  }
  store.updateRun(runId,{context:{issue,sha:'e'.repeat(40)}});
  assert.equal(view().decisionTarget,undefined);
  store.updateRun(runId,{context});
  store.resolveWait(waitId,{repository:a,sha,action:'retry',decisionId:randomUUID()});
  const after = await api();
  assert.deepEqual(after.open,[]);
  assert.equal(after.events.find(row=>row.eventType==='wait.resolved').title,'已要求重新派审');
  assert.equal(view().decisionTarget,undefined);
  store.updateRun(runId,{status:'waiting'});
  store.openWait({runId,stepId:'reviewing',kind:'review_risk',binding:{repository:a,sha,reason:binding.reason},
    card:{title:'旧异常',actions:[{id:'accept',label:'接受风险'}]}});
  const [legacy] = (await api()).open;
  assert.equal(legacy.kind,kind);
  assert.match(legacy.summary,/重新审查/);
  assert.equal(view().driveState.decision.kind,'review-protocol-error');
});

test('investigation requests with and without threads are current only for the selected draft version', async t => {
  const f = await fixture(t);
  const {writer,first} = f;
  function proposal(topic,threadId) {
    const decisionId = randomUUID();
    const item = {decisionId,createdAt:new Date().toISOString(),threadId,revision:privateData,
      binding:{topic,repository:a,epoch:1,target:{path:privateData},draft:{path:privateData},
        scope:{objective:'核实 '+topic}}};
    writer.putClarificationTopic({repository:a,topic,epoch:1,tree:{path:privateData},previewDecisionId:decisionId});
    writer.putInvestigationDecision(item);
    recordInvestigationPreview(writer,item);
    return item;
  }
  const standalone = proposal('alpha');
  const linked = proposal('beta',first.threadId);
  const page = await f.api();
  assert.deepEqual(new Set(page.open.map(item=>item.decisionId)),new Set([standalone.decisionId,linked.decisionId]));
  assert.equal(page.open.find(item=>item.threadId).sequence,1);
  assert.equal(page.events.length,2);
  assert(!JSON.stringify(page).includes(privateData));
  assert.deepEqual(new Set(page.events.map(i=>i.id)),new Set(page.open.map(i=>i.id)));
  writer.putClarificationTopic({repository:a,topic:'beta',tree:{},epoch:2});
  writer.putInvestigationDecision({...standalone,source:'main-agent',decidedAt:new Date().toISOString()});
  const updated = await f.api();
  assert.notEqual(updated.cursor,page.cursor);
  assert.deepEqual(updated.open,[]);
  assert(updated.events.some(row=>row.eventType==='investigation.approved' && row.decisionId===standalone.decisionId));
});

test('activity is restricted to operator/workbench business scopes before pagination', async t => {
  const f = await fixture(t);
  f.start(f.first,'permitted');
  f.start(f.sibling,'sibling-private');
  f.start(f.other,'foreign-private');
  f.ask(f.sibling);
  f.ask(f.other);
  const grant = f.writer.communicationGrant(f.key);
  f.writer.putCommunicationGrant(f.key,{...grant,scopes:[{repository:a,threadId:f.first.threadId},{repository:'global'}]});
  const page = await f.api('?limit=1');
  assert.equal(page.next,null);
  assert.deepEqual(page.open,[]);
  assert.equal(page.events[0].runId,'permitted');
  await f.message(f.other,'secret-update');
  assert.equal((await f.api()).cursor,page.cursor);
  const get = (query,options) => fetch(f.url+query,{headers:f.headers,...options});
  assert.equal((await get('?repository='+b)).status,403);
  assert.equal((await get('/stream?repository='+b)).status,403);
  assert.equal((await get('?limit=101')).status,400);
  assert.equal((await get('?limit=1&limit=2')).status,400);
  assert.equal((await get('?before=invalid')).status,400);
  assert.equal((await get('/stream?after=invalid')).status,400);
  assert.equal((await get('',{method:'POST'})).status,405);
  assert.equal((await get('',{headers:{...f.headers,origin:'https://outsider.invalid'}})).status,403);
  for (const role of ['agent','reader','source','controller']) {
    const {threadId,issue,sessionId} = f.first;
    const extra = role === 'agent' ? {threadId,session:sessionId} : role === 'controller' ? {threadId,issue} : {};
    const {token} = JSON.parse(await readFile(f.grant(role,a,extra)));
    const headers = {authorization:'Bearer '+token,'x-xieshu-session':sessionId};
    assert.equal((await get('',{headers})).status,403);
  }
});

async function stream(url,opts = {}) {
  const response = await fetch(url,{...opts,signal:AbortSignal.timeout(10000)});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function next() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const frame = buffer.slice(0,end);
        buffer = buffer.slice(end+2);
        if (frame.startsWith(':')) continue;
        assert.match(frame,/^id: [a-f0-9]{64}\nevent: activity\ndata: /);
        const cursor = frame.split('\n')[0].slice(4);
        assert.deepEqual(JSON.parse(frame.split('\n')[2].slice(6)),{cursor});
        return cursor;
      }
      const {value,done} = await reader.read();
      if (done) throw Error('stream ended');
      buffer += value;
    }
  }
  return {next,cancel:()=>reader.cancel()};
}

test('SSE invalidation is scope-safe across reconnection, narrowing and revocation', {timeout:15000}, async t => {
  const f = await fixture(t);
  const original = await f.api();
  const url = f.url+'/stream?after='+original.cursor;
  const one = await stream(url,{headers:f.headers});
  f.start(f.other,'invisible');
  f.start(f.first,'visible');
  const cursor = await one.next();
  assert.equal((await f.api()).cursor,cursor);
  assert.notEqual(cursor,original.cursor);
  await one.cancel();
  const question = f.ask(f.first);
  const two = await stream(f.url+'/stream?after='+(await f.api()).cursor,
    {headers:{...f.headers,'last-event-id':cursor}});
  const resumed = await two.next();
  const snapshot = await f.api();
  assert.equal(resumed,snapshot.cursor);
  assert(snapshot.open.some(row=>row.requestId===question.request.requestId));
  const grant = f.writer.communicationGrant(f.key);
  f.writer.putCommunicationGrant(f.key,{...grant,scopes:[{repository:a,threadId:f.sibling.threadId}]});
  const reduced = await two.next();
  assert.notEqual(reduced,resumed);
  const narrowed = await f.api();
  assert.match(narrowed.scopeId,/^[a-f0-9]{64}$/);
  assert.equal(snapshot.scopeId,original.scopeId);
  assert.notEqual(narrowed.scopeId,original.scopeId);
  assert.deepEqual(narrowed,{cursor:reduced,scopeId:narrowed.scopeId,events:[],open:[],next:null});
  f.writer.putCommunicationGrant(f.key,{...grant,role:'reader'});
  await assert.rejects(two.next());
  assert.equal((await fetch(url,{headers:f.headers})).status,403);
});

test('same-origin proxy conveys the new snapshot, replies and resume id and unload aborts the stream', {timeout:15000}, async t => {
  const f = await fixture(t);
  const {url,instance} = await f.plugin();
  const origin = new URL(url).origin;
  assert.equal((await fetch(url,{headers:{origin:'https://example.invalid'}})).status,403);
  assert.equal((await fetch(url+'/stream',{headers:{origin:'https://example.invalid'}})).status,403);
  assert.equal((await fetch(url+'/stream',{method:'POST'})).status,405);
  const before = await (await fetch(url)).json();
  const question = f.ask(f.first);
  const current = await (await fetch(url)).json();
  assert.equal(current.open.length,1);
  assert.equal(current.open[0].requestId,question.request.requestId);
  assert.equal(current.open[0].threadId,f.first.threadId);
  const events = await stream(url+'/stream?after='+current.cursor,{headers:{'last-event-id':before.cursor}});
  assert.equal(await events.next(),current.cursor);
  const reply = new URL('threads/'+f.first.threadId+'/input-requests/'+question.request.requestId+'/answer',url);
  const send = text => fetch(reply,{method:'PUT',headers:{origin,'content-type':'application/json'},
    body:JSON.stringify({operationKey:randomUUID(),answer:{text}})});
  assert.equal((await send('可以')).status,200);
  assert.equal((await send('另一端冲突回复')).status,409);
  assert.equal(await events.next(),(await f.api()).cursor);
  assert.deepEqual((await f.api()).open,[]);
  await instance.dispose();
  await assert.rejects(events.next());
  assert.equal((await fetch(url)).status,404);
});
