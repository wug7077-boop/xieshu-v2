import { issueIntent, requirePlan } from '../domain/planning.mjs';
import { communicationError, communicationRepository, onlyFields } from '../domain/communication.mjs';
import { authenticate, permits } from './communication-access.mjs';

const denied = () => { throw communicationError(403,'scope-denied','当前身份不能访问此任务'); };
const missing = () => { throw communicationError(404,'not-found','任务路径不存在'); };

export async function servePlanning({req,res,service,planning,grant,send,parts,query,read,readJson,subscriptions}) {
  if (!planning || parts.length > 4 || req.headers['x-xieshu-entry']) return missing();
  const [, , id, action] = parts;
  const post = req.method === 'POST';
  if (grant.role === 'agent' && post && id === 'tool' && !action) {
    const task = planning.forAgent(grant.session);
    if (!task || !permits(grant,task.repository,task.threadId)) denied();
    const input = await readJson(req, 5_242_880);
    return send(200,await planning.agent(grant.session,input));
  }
  if (id === 'tool' || !['operator','workbench'].includes(grant.role)) denied();
  const can = (repo,actor=grant) => ['operator','workbench'].includes(actor.role) &&
    permits(actor,repo) && service.isRegistered(repo);
  if (!id && read) {
    onlyFields(query,['repository'],'主任务查询');
    const repos = service.service().repositories.map(communicationRepository).filter(repo=>can(repo));
    if (query.repository) query.repository = communicationRepository(query.repository);
    if (query.repository && !can(query.repository)) denied();
    return send(200,{repositories:repos,tasks:planning.list(query.repository ? [query.repository] : repos)});
  }
  if (!id && post) {
    const input = await readJson(req);
    const selected=input?.repository || (typeof input?.text==='string' && issueIntent(input.text).repository);
    requirePlan(selected,'请先选择项目，或粘贴完整的 GitHub 工单链接');
    const repository=communicationRepository(selected);
    const authorize=()=>{if (!can(repository,authenticate(req.headers,service.grant))) denied();};
    authorize();
    const result=await planning.create({...input,repository},authorize);
    authorize();
    return send(200,result);
  }
  if (!id) return missing();
  const task = planning.get(id);
  if (!can(task.repository)) denied();
  if (read && !action) {
    onlyFields(query,['document','revision','after'],'规划稿查询');
    const after = Number(query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw communicationError(400,'invalid-query','消息序号无效');
    return send(200,planning.snapshot(id,{document:query.document,
      revision:query.revision === undefined ? undefined : Number(query.revision),after}));
  }
  if (post && action === 'phase') return send(200,planning.lifecycle(id,await readJson(req)));
  if (post && action === 'publication') return send(200,await planning.publish(id,await readJson(req),grant));
  if (post && action === 'messages') return send(200,await planning.send(id,await readJson(req)));
  if (post && action === 'resume') {
    onlyFields(await readJson(req),[],'恢复任务');
    planning.start(id);
    return send(200,{id});
  }
  if (!read || action !== 'events') return missing();
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
  if (req.method === 'HEAD') return res.end();
  res.write('retry: 1800\n\n');
  let last, tick = 0, state = '', live = '', busy = false;
  const stop = () => {
    clearInterval(timer);
    subscriptions.delete(stop);
    res.end();
  };
  function poll() {
    try {
      if (!can(task.repository,authenticate(req.headers,service.grant))) return stop();
      const stamp = planning.change(id);
      const value = JSON.stringify({stamp,state,live});
      if (last !== value) {res.write('data: ' + value + '\n\n');last=value;}
      if (tick % 30 === 0) res.write(': alive\n\n');
      if (tick++ % 6 === 0 && !busy && planning.get(id).phase === 'discussion') {
        busy = true;
        planning.sync(id).then(row=>{
          state=row.state ?? '';
          live=row.live ?? '';
        },()=>{state='offline';live='';}).finally(()=>{busy=false;});
      }
    } catch { stop(); }
  }
  const timer = setInterval(poll,500);
  subscriptions.add(stop);
  res.once('close',stop);
  poll();
}
