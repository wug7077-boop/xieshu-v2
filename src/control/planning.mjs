import { fileURLToPath } from 'node:url';
import { planningOrca } from '../agents/planning-orca.mjs';
import { communicationError, communicationRepository, normalizeSessionId, onlyFields, validateOperationKey } from '../domain/communication.mjs';
import { conflict, fingerprint, issueIntent, requirePlan, sections } from '../domain/planning.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { grantAccess } from './communication-access.mjs';
import { initialPlan, planDocument, planTool } from './planning-documents.mjs';
import { specDocument, specList, specReads, specTool } from './spec-documents.mjs';
import { launchDocument, launchList, launchReads, launchTool } from './launch-documents.mjs';
import { githubPublication } from '../github/issue-publication.mjs';
import { inspectEntry, resolveEntry } from './planning-entry.mjs';
import { publicationService } from './issue-publication.mjs';
import { publicationView } from '../domain/issue-publication.mjs';

const cli = fileURLToPath(new URL('../../bin/xieshu.mjs',import.meta.url));
const messageKey = m => fingerprint(m.role + '\n' + m.text);
const userText = text => requirePlan(typeof text === 'string' && text.trim() && text.length <= 20_000,'请用一句话说明需求，最长 20000 字符');
const taskName = text => Array.from(text.trim().replace(/\s+/g,' ')).slice(0,44).join('');

export function planningContext(task, db, env = {}) {
  const outline = Object.entries(task.documents).map(([name,doc])=>{
    const text = db.revision(task.id,name,doc.latest)?.text ?? '';
    const headings = sections(text);
    const top = Math.min(...headings.map(h=>h.level));
    const titles = headings.filter(h=>h.level===top).slice(0,12).map(h=>h.title.slice(0,60));
    const fixed = doc.confirmations.filter(l=>!l.untilRevision).map(l=>l.title.slice(0,60));
    return name+' · '+doc.title+' 第 '+doc.latest+' 轮'+(titles.length?'，目录 '+titles.join(' / '):'')+
      (fixed.length?'，定稿 '+fixed.join(' / '):'')+(doc.preview?.until>Date.now()?'，有未保存预览':'');
  });
  const prefix = env.XIESHU_COMMUNICATION_HOME ? 'XIESHU_COMMUNICATION_HOME='+JSON.stringify(env.XIESHU_COMMUNICATION_HOME)+' ' : '';
  const specs=specList(task).map(s=>{
    const {changed}=specDocument(db,task,s.id).checks;
    return s.id+' · '+s.title+' 第 '+s.latest+' 轮'+(changed.length?'，依据待核对 '+changed.join('、'):'');
  });
  return ['你是此任务的长期主 Agent。自由讨论，不因保存或定稿而建单、开工或合并。',
    '独立成篇的第一份方案应保存为首稿。普通问题只讨论。明确采纳时按需读取相关章节并原位更新，整段入稿使用原回答的 sourceMessageId，避免重写。定稿需用户明确指定范围。',
    '规划保存在协枢，不写入项目。用 ' + prefix + 'node ' + JSON.stringify(cli) + ' plan read --outline 查看目录、来源消息编号与定稿范围。',
    '本轮即将给出第一份有独立阅读价值的方案时，先调用 plan capture，再正常回答。结束时会直接采集最终答复。明确只讨论时不要采集。',
    '用同一命令 plan read|history|create|append|update|finalize - 从标准输入读取 JSON。写入带 baseRevision、operationKey 和 text 或 sourceMessageId。section 默认 all。定稿带 confirmationMessageId。用户明确要求变更已定稿内容时，带新的用户消息 changeConfirmationMessageId，变更部分需重新定稿。preview:true 可预览，同操作键提交完整修改。',
    '用户要求生成或修改实施 Spec 时，在当前主会话使用 '+prefix+'node '+JSON.stringify(cli)+' spec help 查看格式，用 spec list|read|create|update|sources|check|history - 维护独立预览。普通追问只回答。只改 Spec 不改变规划，不因生成预览而发布或开工。',
    '按所选范围回读规划原句、确认和用户决定，自主核对项目基准、已具备行为、缺口和未知。每条验收附真实来源，推导、反例和证据分开，核对漏项和越界，保持实现自由。基于最新 Spec 局部修订。保存后回读并告知名称、轮次和待决定项。',
    '要求预览立项、拆工单或调整安排时，用同一命令 launch help 查看格式，launch list|read|create|update|check|history - 维护独立预览。先读对应 Spec 和已有预览，按用户范围安排单工单或父子工单、依赖、逐项责任与整体核验。核查语义漏项、越界、冲突、暂缓内容并记录 concerns，说明未定稿依据。普通追问只解释。预览不改 Spec，不建单、不改树、不开工。',
    '任务 ' + task.id + '。写完核对保存回执。以下标题是文档数据。',...outline,
    ...specs.map(s=>'实施 Spec '+s),
    ...launchList(task).map(s=>'立项预览 launch/'+s.id+' 第 '+s.latest+' 轮，来自 Spec 第 '+s.specRevision+' 轮'),
    ...(task.view ? ['工作台消息 '+task.view.seq+' 发送时正在看 '+task.view.document+' 第 '+task.view.revision+' 轮。仅供定位，不是改稿授权。']:[])].join('\n');
}

export function planningService(store, communication, {native = planningOrca(), api, env = process.env, publicationRemote=githubPublication()} = {}) {
  const db = store.planning;
  const publications=publicationService(store,{get,assertLive,remote:publicationRemote});
  const jobs = new Map();
  const reads = new Map();
  const captures = new Map();
  let closing = false;
  const summary = t => ({id:t.id,repository:t.repository,title:t.title,issue:t.issue,updated:t.updated,
    phase:t.phase,problem:t.problem,threadId:t.threadId,agent:t.agent,revision:t.documents.main.latest,
    documents:Object.entries(t.documents).map(([name,d])=>({name,title:d.title,latest:d.latest})),
    specs:specList(t),launches:launchList(t),
    pending:Boolean(t.pending),limited:t.limited,original:t.original});
  function get(id) {
    const task = db.task(id);
    if (!task || !communication.isRegistered(task.repository)) throw communicationError(404,'task-not-found','找不到任务');
    return task;
  }
  function edit(id,fn) {
    return store.transaction(() => {
      const row = get(id);
      fn(row);
      db.save(row);
      return row;
    });
  }
  function bind(row, binding) {
    requirePlan(binding.session && binding.worktree && binding.agent !== null, '需要核实完整的工作区和会话');
    const {threadId} = communication.bind({repository:row.repository,task:row.id,session:binding.session});
    grantAccess(store,{role:'agent',repository:row.repository,threadId,session:binding.session,api:api(),env,planning:true},{inTransaction:true});
    Object.assign(row,binding,{threadId,phase:'discussion'});
  }
  function assertLive(task) {
    const thread = communication.binding(task.threadId);
    if (thread.releasedAt || thread.sessionId !== task.session || thread.task !== task.id ||
      thread.repository !== task.repository) throw conflict('原会话绑定已变化，停止投递');
  }
  function importTask(input, binding) {
    const {repository,id,title,documents,messages = []} = input;
    return store.transaction(() => {
      requirePlan(communication.isRegistered(repository) && /^[a-z0-9-]+$/.test(id), '未登记项目或不正确的任务 ID');
      const existing = db.task(id) ?? db.bySession(binding.session);
      if (existing) {
        if (existing.session !== binding.session || existing.id !== id || existing.repository !== repository) throw conflict('已有其他绑定');
        return summary(existing);
      }
      const row = {id,title,repository,original:true,documents:{main:initialPlan()}};
      bind(row,binding);
      db.save(row);
      const sources = new Map();
      for (const m of messages) {
        requirePlan(['user','assistant'].includes(m.role) && typeof m.text === 'string', '只能导入可见消息');
        const seq = db.message(id,m.role,m.text);
        if (m.role === 'assistant') sources.set(fingerprint(m.text),seq);
      }
      for (const [name, doc] of Object.entries(documents)) {
        requirePlan(/^[a-z][a-z0-9-]*$/.test(name) && doc.versions.length, '请核对文稿名称和轮次');
        row.documents[name] = {...initialPlan(),title:doc.title,latest:doc.versions.length};
        doc.versions.forEach((v,i) => {
          requirePlan(typeof v === 'string' && v.trim(), '历史轮次不能为空');
          const source = sources.get(fingerprint(v));
          db.append(id,name,i+1,v,{imported:true,sources:source ? [source] : []});
        });
      }
      row.cursor = binding.cursor ?? messages.slice(-100).map(messageKey);
      db.save(row);
      return summary(row);
    });
  }
  function create(input,authorize=()=>{}) {
    onlyFields(input,['repository','text','operationKey','choice'],'创建任务');
    const {operationKey,text} = input;
    const repository = communicationRepository(input.repository);
    userText(text);
    validateOperationKey(operationKey);
    requirePlan(input.choice===undefined || typeof input.choice==='string','请核对选择的目标');
    const intent = issueIntent(text,repository);
    const checked=inspectEntry(store,repository,intent,publicationRemote);
    const finish=evidence=>{
      authorize();
      return enter(repository,input,intent,evidence);
    };
    return checked ? checked.then(finish) : finish();
  }
  function enter(repository,input,intent,evidence) {
    const {operationKey,text}=input;
    const id = 'plan-' + fingerprint(repository+'\n'+operationKey).slice(0,32);
    const entryKey='entry:'+id;
    const digest=fingerprint(JSON.stringify([text,input.choice]));
    const match = store.transaction(() => {
      const existing = db.task(id);
      if (existing) {
        if (existing.first!==text || existing.entryChoice!==input.choice) throw conflict('同一提交键已有不同的需求或目标');
        return {row:existing};
      }
      const entry=resolveEntry(store,communication,repository,intent,input.choice,evidence);
      const sent=db.entryReceipt(entryKey);
      if (sent && (sent.task!==entry.row?.id || sent.digest!==digest)) throw conflict('这次提交已有其他目标或内容');
      if (entry.ask && entry.row && !sent) {
        const {row,location}=entry;
        const view=location && {document:location.document,revision:location.revision};
        stageMessage(row,entryKey,digest,text,view,entry.locations);
        entry.dispatch=true;
      }
      if (entry.row || entry.legacy || entry.choices) return entry;
      const {issue}=entry;
      requirePlan(communication.isRegistered(repository),'项目未登记');
      const {agent,model,effort} = resolveRoleAgentProfile(store,'main',{repository,env});
      const t = {id,repository,agent,model,effort,issue,title:taskName(text),first:text,entryChoice:input.choice,
        phase:'preparing',documents:{main:initialPlan()},cursor:[]};
      db.save(t);
      db.message(id,'user',text);
      return {row:t};
    });
    if (match.legacy || match.choices) return match;
    const {row,location,locations}=match;
    if (match.ask) {
      const result=()=>({...summary(get(row.id)),location,locations,asked:true});
      return match.dispatch ? dispatch(row).then(result) : result();
    }
    if (match.number) return {...summary(row),location,locations};
    if (!row.session && row.phase === 'preparing') start(row.id);
    return summary(row);
  }

  // 在调用 Orca 之前写入操作状态。重启后只允许按原标记查找工作树。
  function start(id) {
    if (jobs.has(id)) return jobs.get(id);
    const job = Promise.resolve().then(async () => {
      let row = get(id);
      if (row.session) {
        if (row.pending?.key === 'title-'+id) await firstMessage(row);
        else await sync(id);
        return;
      }
      let binding;
      if (row.pending) binding = await native.recover(row);
      else {
        const source = await native.prepare(row);
        row = edit(id,t => {
          if (t.pending || t.session) throw conflict('原建树操作正在核对');
          Object.assign(t,source,{phase:'creating',problem:null,pending:{key:'launch-'+id}});
        });
        binding = await native.launch(row);
      }
      row = edit(id,t => {
        bind(t,binding);
        t.problem = null;
        t.pending = {key:'title-'+id};
      });
      try { await native.title(row); }
      catch { edit(id,t=>{t.titlePending=true;}); }
      await firstMessage(row);
    }).catch(error => {
      if (!communication.isRegistered(db.task(id)?.repository)) return;
      edit(id,t=>{
        if (t.pending?.key === 'launch-'+id && !t.pending.operationId && typeof error.operationId === 'string') {
          t.pending.operationId = error.operationId;
        }
        t.problem = t.session ? '会话待核对' : t.pending ? '建树结果待核对' : 'Orca 暂不可用，请恢复原任务';
      });
    }).finally(()=>jobs.delete(id));
    jobs.set(id,job);
    return job;
  }
  async function firstMessage(row) {
    const {id} = row;
    const prompt = planningContext(row,db,env) + '\n\n用户需求\n' + row.first;
    const ready = edit(id,t=>{
      if (t.pending?.key !== 'title-'+id) throw conflict('首条消息已受理');
      t.bootstrap = fingerprint(prompt);
      t.pending = {key:'first-'+id,text:prompt};
    });
    await dispatch(ready);
  }
  async function dispatch(row) {
    assertLive(row);
    const {key,text} = row.pending;
    try {
      await native.send(row,text);
      edit(row.id,t => {
        if (t.pending?.key === key) {
          t.pending = null;
          t.problem = null;
        }
      });
    } catch {
      edit(row.id,t => {if (t.pending?.key === key) t.problem = '消息回执待核对，暂不重复投递';});
    }
  }
  // 归属核对、操作回执和待发送原文在同一事务登记，提交后才调用 Orca。
  function stageMessage(task,key,digest,text,view,locations) {
    const {id}=task;
    if (!task.session || task.pending || task.phase !== 'discussion') throw conflict('请先核对原会话状态');
    assertLive(task);
    if (view!==undefined) {
      onlyFields(view,['document','revision'],'阅读位置');
      const {document,revision}=view;
      requirePlan(typeof document==='string' && (Object.hasOwn(task.documents,document) ||
        specList(task).some(s=>s.name===document) || launchList(task).some(s=>s.name===document)) &&
        Number.isSafeInteger(revision) && revision>0 &&
        db.revision(id,document,revision),'请刷新文稿后再发送');
    }
    task.pending = {key,text};
    // 新消息不能沿用前一轮尚未完成的采集许可。
    delete task.capture;
    (task.echoes ??= []).push(messageKey({role:'user',text}));
    const seq=db.message(id,'user',text);
    task.view=view && {...view,seq,locations};
    db.record(id,key,digest,{seq});
    db.save(task);
  }
  async function send(id,input) {
    onlyFields(input,['text','operationKey','view'],'发送消息');
    const {text,operationKey,view} = input;
    validateOperationKey(operationKey);
    userText(text);
    const key = 'say:' + operationKey;
    const digest = fingerprint(view===undefined?text:JSON.stringify({text,view}));
    const row = store.transaction(()=>{
      const prior = db.receipt(id,key);
      if (prior?.digest !== undefined && prior.digest !== digest) throw conflict('同一操作键已发送不同消息');
      if (prior) return null;
      const task = get(id);
      stageMessage(task,key,digest,text,view);
      return task;
    });
    if (row) await dispatch(row);
    return summary(get(id));
  }
  function lifecycle(id,input) {
    onlyFields(input,['operationKey','phase'],'任务状态');
    const {phase,operationKey} = input;
    validateOperationKey(operationKey);
    requirePlan(['closed','discussion'].includes(phase),'状态无效');
    const key = 'phase:' + operationKey;
    return store.transaction(()=>{
      const row = get(id);
      const prior = db.receipt(id,key);
      if (prior && prior.digest !== phase) throw conflict('状态操作键已使用');
      if (prior) return summary(row);
      if (!row.session || row.pending) throw conflict('请先核对原会话状态');
      assertLive(row);
      row.phase = phase;
      if (phase === 'closed') delete row.capture;
      db.record(id,key,phase,{phase});
      db.save(row);
      return summary(row);
    });
  }
  // 老版本 Hook 或隔离的凭据目录可能让 Stop 回执缺席。仅在 Orca 确认同一轮完成、
  // 且归档末条和原生最终回答逐字相同时，补办本轮已请求的首稿采集。
  function settleCapture(row,messages,final) {
    if (!row.capture) return row;
    const saved = db.messages(row.id);
    const last = saved.at(-1);
    const user = saved.findLast(m=>m.role==='user');
    const expectedUser = row.capture === true ? saved[0]?.seq : row.capture.user;
    if (!user || user.seq !== expectedUser || row.phase !== 'discussion' || row.documents.main.latest) {
      delete row.capture;
      db.save(row);
      return row;
    }
    if (!final) return row;
    const nativeUser = messages.findLast(m=>m.role==='user');
    if (!nativeUser || last?.role !== 'assistant' || last.text !== messages.at(-1)?.text) return row;
    const first = user.seq === saved[0].seq && fingerprint(nativeUser.text) === row.bootstrap;
    // 早期版本只保存了布尔标记。仅在首条需求仍是唯一用户消息时接续。
    if (row.capture === true ? !first : last.seq <= row.capture.after) return row;
    if (!first && nativeUser.text !== user.text) return row;
    delete row.capture;
    db.save(row);
    planTool(store,row.id,{action:'create',baseRevision:0,sourceMessageId:last.seq,operationKey:'capture-'+last.seq});
    return get(row.id);
  }
  function watchCapture(id,attempt=0) {
    if (closing || captures.has(id) || attempt>=80) return;
    const timer = setTimeout(async()=>{
      captures.delete(id);
      try {
        const task=get(id);
        if (!task.capture || task.phase !== 'discussion') return;
        await sync(id);
        if (!get(id).capture) return;
      } catch { /* 断线后仍可在任务页继续核对。 */ }
      watchCapture(id,attempt+1);
    },Math.min(3_000 + attempt*1000,15_000));
    timer.unref();
    captures.set(id,timer);
  }
  async function sync(id) {
    if (reads.has(id)) return reads.get(id);
    const task = get(id);
    if (!task.session) return summary(task);
    assertLive(task);
    const job = native.read(task).then(({messages,state,limited,live,final}) => {
      const keys = messages.map(messageKey);
      const updated = store.transaction(()=>{
        const row = get(id);
        assertLive(row);
        const previous = row.cursor ?? [];
        let overlap = Math.min(keys.length,previous.length);
        while (overlap && !previous.slice(-overlap).every((k,i)=>keys[i]===k)) overlap--;
        if (!keys.length || overlap === keys.length) return settleCapture(row,messages,final);
        if (previous.length && !overlap && !limited) throw conflict('会话历史无法连续核对');
        if (limited && !overlap) row.limited = true;
        for (const msg of messages.slice(overlap)) {
          const first = msg.role === 'user' && fingerprint(msg.text) === row.bootstrap;
          if (first || (row.pending?.text === msg.text && msg.role === 'user')) {
            if (row.pending?.text === msg.text) { row.pending = null; row.problem = null; }
          }
          if (first) continue;
          const known = row.echoes?.indexOf(messageKey(msg)) ?? -1;
          if (known >= 0) { row.echoes.splice(known,1); continue; }
          db.message(id,msg.role,msg.text);
        }
        row.cursor = keys;
        db.save(row);
        return settleCapture(row,messages,final);
      });
      return {...summary(updated),state,live};
    }).finally(()=>reads.delete(id));
    reads.set(id,job);
    return job;
  }
  return {
    create,send,sync,start,get,lifecycle,
    publish:publications.publish,recoverPublications:publications.recoverPublications,
    async close() {
      closing = true;
      for (const timer of captures.values()) clearTimeout(timer);
      captures.clear();
      await Promise.allSettled([publications.close(),...jobs.values(),...reads.values()]);
    },
    list:repos => repos.flatMap(repo=>db.list(repo)).sort((a,b)=>b.updated-a.updated).map(summary),
    async adopt(input) {
      const session = normalizeSessionId(input.session);
      const binding = await native.existing(input.repository,session);
      const latest = await native.read(binding);
      return importTask({...input,messages:input.messages ?? latest.messages},
        {...binding,cursor:latest.messages.map(messageKey),limited:!input.messages && latest.limited});
    },
    snapshot(id,{document,revision,after = 0}={}) {
      const task = get(id);
      const plan=document?.startsWith('launch/') ? launchDocument(db,task,document.slice(7),revision,true) :
        document?.startsWith('spec/') ? specDocument(db,task,document.slice(5),revision,true) :
        planDocument(db,task,document,revision,true);
      if (plan.proposal) plan.publication=publicationView(db.publication(id,plan.id));
      return {...summary(task),messages:db.messages(id,after),plan};
    },
    forAgent:session => db.bySession(session),
    async agent(session,input) {
      const task = db.bySession(session);
      if (!task) throw communicationError(404,'task-not-found','此会话没有绑定主任务');
      assertLive(task);
      requirePlan(typeof input?.action === 'string','需要指定规划操作');
      if (task.phase === 'closed' && !['read','history','context',...specReads,...launchReads].includes(input.action)) throw conflict('请先从任务卡恢复讨论');
      if (input.action.startsWith('launch-')) {
        const result=launchTool(store,task.id,input);
        if (input.action==='launch-read') result.publication=publicationView(db.publication(task.id,result.id));
        return result;
      }
      if (input.action.startsWith('spec-')) {
        const citesMessage=Array.isArray(input.items) && input.items.some(i=>
          Array.isArray(i?.sources) && i.sources.some(s=>s?.messageId));
        if (!specReads.includes(input.action) && (input.requestMessageId || citesMessage)) {
          await sync(task.id).catch(()=>{});
          assertLive(get(task.id));
        }
        return specTool(store,task.id,input);
      }
      if (input.action === 'context') return {context:planningContext(task,db,env)};
      if (input.action === 'capture') {
        if (task.documents.main.latest) throw conflict('已经有首稿');
        await sync(task.id).catch(()=>{});
        edit(task.id,t=>{
          if (t.documents.main.latest || t.phase !== 'discussion') throw conflict('当前任务不能采集首稿');
          const saved=db.messages(t.id);
          const user=saved.findLast(m=>m.role==='user');
          requirePlan(user,'未找到当前用户消息');
          t.capture = {user:user.seq,after:saved.at(-1).seq};
        });
        watchCapture(task.id);
        return {capture:true};
      }
      if (input.action === 'stop') {
        if (task.view) edit(task.id,row=>{delete row.view;});
        clearTimeout(captures.get(task.id));
        captures.delete(task.id);
        const unfinished = Object.values(task.documents).some(doc=>doc.preview);
        if (unfinished) edit(task.id,row=>{for (const doc of Object.values(row.documents)) delete doc.preview;});
        if (!task.capture) {
          if (input.text) {
            const last = db.messages(task.id).at(-1);
            if (last?.role !== 'assistant' || last.text !== input.text) {
              edit(task.id,row=>{
                db.message(task.id,'assistant',input.text);
                (row.echoes ??= []).push(messageKey({role:'assistant',text:input.text}));
              });
            }
          }
          return unfinished ? {unsaved:true} : {};
        }
        return store.transaction(()=>{
          const current = get(task.id);
          if (!current.capture) return {};
          delete current.capture;
          db.save(current);
          if (!input.text || current.documents.main.latest) return {unsaved:!input.text};
          const last = db.messages(task.id).at(-1);
          let seq = last?.seq;
          if (last?.role !== 'assistant' || last.text !== input.text) {
            seq = db.message(task.id,'assistant',input.text);
            (current.echoes ??= []).push(messageKey({role:'assistant',text:input.text}));
            db.save(current);
          }
          return planTool(store,task.id,{action:'create',baseRevision:0,sourceMessageId:seq,operationKey:'capture-'+seq});
        });
      }
      if (['read','history','finalize'].includes(input.action) || input.sourceMessageId || input.changeConfirmationMessageId) await sync(task.id).catch(()=>{});
      return planTool(store,task.id,input);
    },
    change:id => db.changes(id),
  };
}
