import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { communicationClient } from '../src/control/communication-http.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repository = 'acme/demo';
const session = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
async function command(args, env, input, options = {}) {
  const p = spawn(process.execPath,args,{env,stdio:['pipe','pipe','pipe'],...options});
  let stdout = '',stderr = '';
  p.stdout.on('data',c => stdout += c);
  p.stderr.on('data',c => stderr += c);
  const ended = once(p,'exit');
  p.stdin.end(input);
  assert.equal((await ended)[0],0,stderr);
  return JSON.parse(stdout);
}

test('trusted CLI bindings, principal-scoped API, installed native hooks, restart and explicit acknowledgement',async t => {
  const home = await mkdtemp(path.join(os.tmpdir(),'communication-native-'));
  const state = path.join(home,'registry.sqlite');
  const env = {...process.env,XIESHU_COMMUNICATION_HOME:home,XIESHU_PROJECT_STATE:state};
  delete env.ORCA_AGENT_SESSION_ID;
  t.after(() => rm(home,{recursive:true,force:true}));
  const db = openProjectStore(state);
  db.put({state:'active',profile:{repository}});
  db.put({state:'active',profile:{repository:'acme/unrelated'}});
  t.after(() => db.close());
  const server = spawn(process.execPath,['bin/project.mjs','communication','serve','--port','0'],{env,stdio:['ignore','pipe','inherit']});
  const ended = once(server,'exit');
  t.after(async () => { server.kill(); await ended; });
  const ready = await Promise.race([once(server.stdout,'data'),ended.then(([code]) => {throw Error('serve 提前退出 ' + code);})]);
  const {url} = JSON.parse(ready[0]);
  env.XIESHU_COMMUNICATION_API = url;
  const cli = (args,native=env) => command(['bin/project.mjs','communication',...args],native);
  const grant = (role,extra=[]) => cli(['grant',repository,'--role',role,...extra]);
  env.XIESHU_OPERATOR_CREDENTIAL = (await grant('operator')).file;
  const {threadId:id} = await cli(['bind',repository,'--issue','7','--session',session]);
  const {threadId:b} = await cli(['bind',repository,'--task','second','--session',other]);
  const credential = async (role,extra,sessionId) => {
    const {file} = await grant(role,extra);
    const {token} = JSON.parse(await readFile(file));
    return {token,client:communicationClient(url,{token,session:sessionId})};
  };
  const {client:web,token:webToken} = await credential('workbench');
  const {client:agent,token} = await credential('agent',['--issue','7','--session',session],session);
  const {client:sibling} = await credential('agent',['--task','second','--session',other],other);
  const reader = (await credential('reader',['--issue','7'])).client;
  const source = (await credential('source',['--issue','7'])).client;
  const refused = (p,status=403) => assert.rejects(p,{status});
  const anonymous = communicationClient(url);
  await refused(anonymous.service(),401);
  await refused(anonymous.view(id),401);
  await refused(anonymous.bind({repository,task:'rogue',session}),401);
  assert.equal((await fetch(url+'/v1/threads/'+id,{headers:{'x-xieshu-role':'agent','x-xieshu-session':session}})).status,401);
  await refused(agent.bind({repository,issue:9,session}));
  await refused(web.bind({repository,issue:9,session}));
  await refused(web.threads({repository:'acme/unrelated'}));
  assert.deepEqual((await web.service()).repositories,[repository]);
  assert.equal((await web.service()).store,undefined);
  await refused(communicationClient(url,{token,session:other}).view(id));
  await refused(agent.view(b)); await refused(agent.events(b,0)); await refused(agent.confirmRead(b,0));
  await refused(sibling.answer(id,'request',{operationKey:'bad',answer:{text:'x'}},{entry:'main-agent'}));
  await refused(reader.view(b)); await refused(reader.message(id,{operationKey:'bad',text:'x'}));
  await refused(web.confirmRead(id,0)); await refused(source.request(id,{kind:'clarification',question:'x',operationKey:'x'}));
  // Exercise the independent server directly with a valid machine credential.
  const raw = (path,method,headers,body) => new Promise((resolve,reject) => {
    const req = http.request(url + '/v1/' + path,{method,headers:{authorization:'Bearer ' + webToken,...headers}},res => {
      let text = ''; res.on('data',c => text += c);
      res.on('end',() => resolve([res.statusCode,JSON.parse(text).code]));
    });
    req.on('error',reject); req.end(body);
  });
  for (const [path,method,headers,body,status,code] of [
    ['service','GET',{Host:'elsewhere.invalid'},undefined,403,'host-rejected'],
    ['service','GET',{Origin:url},undefined,403,'origin-rejected'],
    ['threads/'+id+'/messages','POST',{'Content-Type':'text/plain'},'{}',415,'json-required'],
    ['threads/'+id+'/messages','POST',{'Content-Type':'application/json'},'{',400,'invalid-json'],
    ['threads/'+id+'/messages','POST',{'Content-Type':'application/json'},'x'.repeat(70_000),413,'body-too-large'],
    ['threads/'+id+'/events?after=-1','GET',{},undefined,400,'invalid-sequence'],
    ['threads?repository=acme%2Fdemo&extra=1','GET',{},undefined,400,'invalid-query'],
    ['threads?repository=acme%2Funrelated','GET',{},undefined,403,'scope-denied'],
    ['threads','POST',{'Content-Type':'application/json'},'{}',403,'scope-denied'],
  ]) assert.deepEqual(await raw(path,method,headers,body),[status,code],path);
  const message = {operationKey:'1',text:'请核对'};
  const first = await web.message(id,message);
  const notice = await source.message(id,message);
  assert.notEqual(notice.eventId,first.eventId);
  assert.equal((await source.message(id,message)).eventId,notice.eventId);
  await refused(source.message(id,{...message,text:'改变'}),409);
  await agent.message(id,{operationKey:'reply',text:'已看到',replyTo:first.sequence});
  const ask = (client,id) => client.request(id,{kind:'choice',options:['A','B'],operationKey:'ask',question:'选哪一个？'});
  const q = await ask(agent,id);
  await ask(sibling,b);
  const body = {operationKey:'answer',answer:{option:'B'}};
  const answer = await web.answer(id,q.request.requestId,body);
  const {file} = await grant('agent',['--issue','7','--session',session]);
  assert.equal((await readFile(file,'utf8')).includes(token),true);
  await cli(['install-hooks',home]);
  const hooks = JSON.parse(await readFile(path.join(home,'.codex/hooks.json'))).hooks;
  const native = {...env,ORCA_AGENT_SESSION_ID:session};
  delete native.XIESHU_COMMUNICATION_API;
  delete native.XIESHU_OPERATOR_CREDENTIAL;
  const runHook = async (event,payload={}) => {
    const script = hooks[event][0].hooks[0].command;
    const child = spawn('sh',['-c',script],{cwd:home,env:native,stdio:['pipe','pipe','inherit']});
    let stdout=''; child.stdout.on('data',c => stdout+=c);
    const exit=once(child,'exit');
    child.stdin.end(JSON.stringify({session_id:'native-runtime',hook_event_name:event,...payload}));
    assert.equal((await exit)[0],0);
    return JSON.parse(stdout);
  };
  const stage = async () => (await web.view(id)).requests[0].stage;
  for (const event of ['SessionStart','UserPromptSubmit']) {
    const result = await runHook(event,event === 'UserPromptSubmit' ? {prompt:'继续处理'} : {});
    assert.match(result.hookSpecificOutput.additionalContext,/选择「B」/);
    assert.match(result.hookSpecificOutput.additionalContext,/communication ack/);
    assert.equal(await stage(),'saved');
  }
  await cli(['ack',repository,'--issue','7','--sequence',String(answer.sequence)],native);
  assert.equal(await stage(),'read');
  assert.deepEqual(await runHook('Stop'),{});
  await agent.message(id,{operationKey:'result',replyTo:answer.sequence,text:'结论'});
  assert.equal(await stage(),'result');
  assert.equal((await sibling.view(b)).requests[0].stage,'open');
  db.putFlowPlugin({id:'workbench-control',scope:'global',enabled:false});
  assert.equal((await web.answer(id,q.request.requestId,body)).duplicate,true);
  await refused(web.message(id,{operationKey:'after',text:'旧入口'}),409);
  await runHook('UserPromptSubmit',{turn_id:'t1',prompt:'普通消息'});
  await runHook('UserPromptSubmit',{turn_id:'t1',prompt:'普通消息'});
  const stop = {turn_id:'t1',last_assistant_message:'已记录该消息'};
  await runHook('Stop',stop); await runHook('Stop',stop);
  const q2 = await agent.request(id,{kind:'choice',options:['C','D'],operationKey:'q2',question:'继续？'});
  await runHook('UserPromptSubmit',{turn_id:'t2',prompt:'C'});
  const saved = (await web.view(id)).requests.find(r => r.requestId === q2.request.requestId);
  assert.equal(saved.stage,'saved');
  assert.equal(saved.answer.option,'C');
  await cli(['ack',repository,'--issue','7','--sequence',String(saved.resolution.sequence)],native);
  await runHook('Stop',{turn_id:'t2',last_assistant_message:'按 C 处理'});
  const view = await web.view(id);
  assert.equal(view.requests.at(-1).stage,'result');
  assert.equal(view.events.filter(e=>e.message?.text==='普通消息').length,1);
  assert.equal(view.events.filter(e=>e.message?.text==='已记录该消息').length,1);
  assert.equal(view.events.at(-1).message.replyTo,saved.resolution.sequence);
  // A managed platform turn and its Stop must not become a user message or an answer to a prior turn.
  for (const prompt of ['──── From: WORKER (worker_done) ────\n投递反馈','=== TASK ===\n控制端派工']) {
    const before = (await web.view(id)).events.length;
    assert.deepEqual(await runHook('UserPromptSubmit',{prompt,turn_id:'platform'}),{});
    await runHook('Stop',{turn_id:'platform',last_assistant_message:'给协调者的回执'});
    assert.equal((await web.view(id)).events.length,before);
  }
  // Identical texts in distinct real turns survive, each retried prompt / Stop produces one pair.
  for (const turn of ['repeat-1','repeat-2',null,null]) {
    const identity = turn ? {turn_id:turn} : {};
    const before = (await web.view(id)).events.length;
    for (let i=0;i<2;i++) await runHook('UserPromptSubmit',{...identity,prompt:'同样的消息'});
    for (let i=0;i<2;i++) await runHook('Stop',{...identity,last_assistant_message:'同样的回复'});
    const newEvents = (await web.view(id)).events.slice(before);
    assert.deepEqual(newEvents.map(e=>e.message.text),['同样的消息','同样的回复']);
    assert.equal(newEvents[1].message.replyTo,newEvents[0].sequence);
  }
  db.put({state:'removed',profile:{repository}});
  await refused(agent.threads({session})); await refused(agent.view(id));
});
