import { authenticate, actorFor, permits, permitsGlobalConfig, digest } from './communication-access.mjs';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import {
  communicationRepository,
  communicationThreadId,
  communicationError,
  onlyFields,
  validThreadId,
  validateOperationKey,
  validatePrincipal,
} from '../domain/communication.mjs';

export const DEFAULT_COMMUNICATION_API = 'http://127.0.0.1:4330';
export const DEFAULT_COMMUNICATION_PORT = 4330;
const BODY_LIMIT = 65_536;
// Reserve room for the operation key on top of the gate page's 256 KiB body.
// 超限正文继续读到这个上限，保证客户端能收到 413；再大直接断开。
const DRAIN_LIMIT = 1_048_576;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const WORKBENCH_COMMAND_FIELDS = {
  'agents/profiles': ['scope', 'repository', 'role', 'agent', 'model', 'effort', 'reset', 'operationKey'],
  'config/global': ['operationKey', 'expectedRevision', 'set', 'unset'],
  'config/project': ['repository', 'operationKey', 'expectedRevision', 'set', 'unset'],
  'config/container': ['repository', 'containerId', 'operationKey', 'expectedRevision', 'set', 'unset'],
  'projects/pause': ['repository', 'operationKey'],
};

const notFound = () => communicationError(404, 'not-found', '接口路径不存在');
const methodNotAllowed = allow => communicationError(405, 'method-not-allowed', '接口不支持该请求方法', { allow });

// 读完正文再答复：正文未读完就应答，内核会以连接重置收尾，客户端看不到错误码。
async function readBody(req, limit = BODY_LIMIT) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length <= limit) chunks.push(chunk);
    else if (length > DRAIN_LIMIT) req.destroy();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), length };
}

async function readJson(req, limit = BODY_LIMIT) {
  const json = req.headers['content-type']?.split(';')[0].trim() === 'application/json';
  const { text, length } = await readBody(req, limit);
  if (!json) throw communicationError(415, 'json-required', '写入需要 JSON 请求');
  if (length > limit) throw communicationError(413, 'body-too-large', '请求正文超出大小限制');
  try {
    return JSON.parse(text);
  } catch {
    throw communicationError(400, 'invalid-json', '请求正文不是有效的 JSON');
  }
}

function onlyQuery(query, allowed) {
  if (Object.keys(query).some(key => !allowed.includes(key)) || Object.values(query).some(value => value === '')) {
    throw communicationError(400, 'invalid-query', '接口不接受这些查询参数');
  }
}

function integerQuery(query, key, { min = 0 } = {}) {
  const value = query[key];
  if (value === undefined) return min;
  if (!/^\d{1,15}$/.test(value) || Number(value) < min) throw communicationError(400, 'invalid-sequence', `${key} 须为不小于 ${min} 的整数`);
  return Number(value);
}

function eventCursor(value) {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw communicationError(400, 'invalid-sequence', '变更游标须为非负安全整数');
  }
  return Number(value);
}

function permitsAllRegisteredProjects(grant, service) {
  if (!['operator', 'workbench'].includes(grant.role)) return false;
  const registeredRepos = service.service().repositories;
  return registeredRepos.length > 0 && registeredRepos.every(repo => permits(grant, repo.toLowerCase()));
}

function streamChanges(req, res, service, query, grant, {pollIntervalMs, heartbeatIntervalMs, subscriptions}) {
  onlyQuery(query, ['afterSeq', 'repository', 'threadId']);
  let afterSeq = eventCursor(req.headers['last-event-id'] ?? query.afterSeq);
  const repository = query.repository?.toLowerCase();
  const threadId = query.threadId;
  const denied = () => { throw communicationError(403, 'scope-denied', '接入身份未获该变更范围授权'); };
  function binding(id) {
    try { return service.binding(id); }
    catch (error) {
      if (['thread-not-found', 'repository-not-registered'].includes(error.code)) return null;
      throw error;
    }
  }
  function authorizeScope(current) {
    if (current.role === 'controller' || !current.scopes.some(scope =>
      (!repository || scope.repository === repository) && (!threadId || !scope.threadId || scope.threadId === threadId))) denied();
    if (repository && !threadId && !permits(current, repository, undefined)) denied();
    if (threadId) {
      const thread = binding(threadId);
      if (!thread || (repository && thread.repository !== repository) || !permits(current, thread.repository, threadId) ||
          (current.role === 'agent' && thread.sessionId !== current.session)) denied();
    }
  }
  authorizeScope(grant);
  res.shouldKeepAlive = false;
  res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'});
  if (req.method === 'HEAD') return res.end();
  res.flushHeaders();

  let timer;
  let lastFrameAt = Date.now();
  const schedule = ms => { timer = setTimeout(poll, ms); };
  // 慢客户端的续读位置只推进到已交给 socket 的最后一帧，等 drain 后从库里取下一页。
  function write(frame) {
    lastFrameAt = Date.now();
    if (res.write(frame)) return true;
    res.once('drain', poll);
    return false;
  }
  function poll() {
    if (res.destroyed) return;
    try {
      const page = service.readChanges({afterSeq, repository, threadId, authorize() {
        // Resolve the credential and project membership on the same SQLite snapshot as this page.
        const current = authenticate(req.headers, service.grant);
        authorizeScope(current);
        return (repo, id, kind) => {
          if (kind === 'global-config') return (!repository || repository === 'global') && !threadId && permitsGlobalConfig(current);
          if (['agent-profile', 'project-config', 'container-config', 'code-governance-binding', 'code-governance-waiver'].includes(kind) &&
              !['workbench', 'operator'].includes(current.role)) return false;
          if (repo === 'global') return !repository && !threadId && permitsAllRegisteredProjects(current, service);
          return permits(current, repo, id) && service.isRegistered(repo) &&
            (current.role !== 'agent' || Boolean(id && binding(id)?.sessionId === current.session));
        };
      }});
      const advanced = page.watermark > afterSeq;
      if (page.kind === 'snapshot') {
        afterSeq = page.watermark;
        if (!write(`id: ${afterSeq}\nevent: snapshot\ndata: ${JSON.stringify({watermark: afterSeq, snapshot: page.snapshot})}\n\n`)) return;
      } else {
        for (const event of page.events) {
          afterSeq = event.changeSeq;
          if (!write(`id: ${afterSeq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`)) return;
        }
        afterSeq = page.watermark;
      }
      if (Date.now() - lastFrameAt >= heartbeatIntervalMs && !write(': heartbeat\n\n')) return;
      schedule(advanced ? 0 : pollIntervalMs);
    } catch {
      // 响应头已发送，授权撤回或短查失败时结束连接，客户端用最后收到的 id 重连。
      res.destroy();
    }
  }
  function cleanup() {
    clearTimeout(timer);
    res.off('drain', poll);
    subscriptions.delete(stop);
  }
  function stop() {
    cleanup();
    res.end();
    res.destroy();
  }
  subscriptions.add(stop);
  res.once('close', cleanup);
  poll();
}

// An activity frame invalidates the whole authorized snapshot. Clients can
// recover after coalesced updates or disconnection by paging through the journal.
function streamActivity(req, res, read, after, {pollIntervalMs, heartbeatIntervalMs, subscriptions}) {
  let cursor = req.headers['last-event-id'] ?? after;
  if (cursor !== undefined && !/^[a-f0-9]{64}$/.test(cursor)) {
    throw communicationError(400, 'invalid-cursor', '无效的事件流游标');
  }
  const initial = read();
  res.shouldKeepAlive = false;
  res.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8'});
  if (req.method === 'HEAD') return res.end();
  res.flushHeaders();
  let timer;
  let lastFrameAt = Date.now();
  function cleanup() {
    clearTimeout(timer);
    res.off('drain',poll);
    subscriptions.delete(stop);
  }
  function stop() {
    cleanup();
    res.destroy();
  }
  function poll(snapshot) {
    if (res.destroyed) return;
    try {
      const latest = snapshot ?? read();
      let frame;
      if (latest.cursor !== cursor) {
        cursor = latest.cursor;
        frame = `id: ${cursor}\nevent: activity\ndata: ${JSON.stringify(latest)}\n\n`;
      } else if (Date.now() - lastFrameAt >= heartbeatIntervalMs) frame = ': heartbeat\n\n';
      if (frame) {
        lastFrameAt = Date.now();
        if (!res.write(frame)) return res.once('drain',poll);
      }
      timer = setTimeout(poll,pollIntervalMs);
    } catch { stop(); }
  }
  subscriptions.add(stop);
  res.once('close',cleanup);
  poll(initial);
}

// 沟通接口独立于工作台宿主运行，只监听本机回环地址。控制端按机器凭据派生参与方角色与事项范围。
export function createCommunicationServer(service, {
  planningRoute, delegations, legacyDispatch, wakeGateway, onWakeQueued, workbenchCommands, agentProfiles, codeGovernance, orchestratorRoute, pollIntervalMs = 500, heartbeatIntervalMs = 15_000,
} = {}) {
  const subscriptions = new Set();
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    try {
      // 浏览器只能经工作台的同源代理接入：带 Origin 或改写 Host 的请求一律拒绝。
      if (req.headers.origin !== undefined) {
        throw communicationError(403, 'origin-rejected', '请从本机工作台的任务对话页面办理');
      }
      let host;
      try { host = new URL('http://' + req.headers.host); } catch { host = null; }
      const port = req.socket.localPort;
      if (!host || !LOOPBACK_HOSTS.includes(host.hostname) || host.port !== String(port)) {
        throw communicationError(403, 'host-rejected', '请求须使用控制端的本机回环地址');
      }
      const grant = authenticate(req.headers, service.grant);
      const denied = () => { throw communicationError(403,'scope-denied','接入身份未获该仓库、事项或操作授权'); };
      const entry = req.headers['x-xieshu-entry'];
      const url = new URL(req.url, 'http://127.0.0.1');
      const query = Object.fromEntries(url.searchParams);
      const parts = url.pathname.slice(1).split('/');
      if (parts.length > 6) throw notFound();
      const [version, resource, threadId, sub, requestId, tail] = parts;
      const read = method === 'GET';
      if (orchestratorRoute && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/orchestrator/'))) {
        if (!['operator', 'workbench', 'agent'].includes(grant.role)) denied();
        const normalizedPath = url.pathname.startsWith('/v1/orchestrator/')
          ? '/api/' + url.pathname.slice('/v1/orchestrator/'.length)
          : url.pathname;
        const handled = await orchestratorRoute({
          req, res, pathname: normalizedPath, query, readJson, grant,
          actor: `${grant.role}:${grant.id ?? grant.session ?? 'local'}`,
          subscriptions,
          reauthenticate: () => authenticate(req.headers, service.grant),
        });
        if (handled) return;
      }
      if (version !== 'v1') throw notFound();

      if (resource === 'planning' && planningRoute) {
        return await planningRoute({req,res,service,grant,send,parts,query,read,readJson,subscriptions});
      }
      if (resource === 'service' && threadId === undefined) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, []);
        const { repositories, store, ...info } = service.service();
        return send(200,{ ...info, repositories:repositories.filter(repo => grant.scopes.some(s => s.repository === repo.toLowerCase())),
          ...(grant.role === 'workbench' && {actor: {role: 'user', entry: 'workbench', principal: grant.id}}),
          ...(['operator','controller'].includes(grant.role) && {senderHealth: wakeGateway?.health() ?? {state: 'sender-unavailable'}}),
          ...(grant.role === 'operator' && store && {storeId: digest(store)}) });
      }
      if (grant.role === 'controller' && !(resource === 'threads' && threadId && parts.length === 4 &&
          ['wakes','delivery-observations'].includes(sub))) denied();
      if (resource === 'agents' && parts.length === 3 && ['catalog', 'models', 'profiles'].includes(threadId) &&
          !(threadId === 'profiles' && method === 'POST')) {
        if (!['workbench', 'operator'].includes(grant.role) || entry !== undefined) denied();
        if (!read) throw methodNotAllowed(threadId === 'profiles' ? 'GET, HEAD, POST' : 'GET, HEAD');
        onlyQuery(query, threadId === 'models' ? ['repository', 'agent', 'role', 'refresh'] : ['repository']);
        if (query.refresh !== undefined && query.refresh !== '1') {
          throw communicationError(400, 'invalid-query', '刷新模型目录需要 refresh=1');
        }
        const repository = query.repository === undefined ? undefined : communicationRepository(query.repository);
        if (repository === undefined ? !permitsAllRegisteredProjects(grant, service)
          : !permits(grant, repository) || !service.isRegistered(repository)) denied();
        const handler = agentProfiles?.[threadId];
        if (!handler) throw communicationError(503, 'command-unavailable', 'Agent 配置查询未装配');
        return send(200, await handler({ repository, agent: query.agent, role: query.role, refresh: query.refresh === '1' }));
      }
      const controlCommand = resource + '/' + threadId;
      if (parts.length === 3 && Object.hasOwn(WORKBENCH_COMMAND_FIELDS, controlCommand)) {
        if (!['workbench', 'operator'].includes(grant.role) || entry !== undefined) denied();
        const config = resource === 'config';
        if (method !== 'POST' && !(config && read)) throw methodNotAllowed(config ? 'GET, HEAD, POST' : 'POST');
        const targetFields = threadId === 'global' ? [] : threadId === 'project' ? ['repository']
          : ['repository', 'containerId'];
        onlyQuery(query, config && read ? targetFields : []);
        const body = config && read ? query : onlyFields(await readJson(req, BODY_LIMIT),
          WORKBENCH_COMMAND_FIELDS[controlCommand], '工作台控制命令');
        const profile = controlCommand === 'agents/profiles';
        if (profile || !config && body.operationKey !== undefined) validateOperationKey(body.operationKey);
        const global = controlCommand === 'config/global' || profile && body.repository === undefined;
        if (!global) body.repository = communicationRepository(body.repository);
        function authorize() {
          const current = authenticate(req.headers, service.grant);
          if (current.id !== grant.id || current.role !== grant.role) denied();
          if (global) {
            if (config ? !permitsGlobalConfig(current) : !permitsAllRegisteredProjects(current, service)) denied();
          } else if (!permits(current, body.repository) || !service.isRegistered(body.repository)) denied();
        }
        authorize();
        if (!workbenchCommands) throw communicationError(503, 'command-unavailable', '工作台控制命令未装配');
        return send(200, await workbenchCommands(controlCommand, body, grant, authorize, {read}));
      }
      if (resource === 'code-governance') {
        if (!codeGovernance) throw communicationError(503, 'command-unavailable', '代码治理控制接口未装配');
        const permitsRepo = (current, repo) => service.isRegistered(repo) && (
          current.role === 'agent'
            ? current.scopes.some(s => s.repository === repo)
            : permits(current, repo)
        );
        if (parts.length === 3 && threadId === 'matrix') {
          if (!['workbench', 'operator'].includes(grant.role) || entry !== undefined) denied();
          if (!read) throw methodNotAllowed('GET, HEAD');
          onlyQuery(query, ['repository']);
          const repository = query.repository === undefined ? undefined : communicationRepository(query.repository);
          if (repository !== undefined && !permitsRepo(grant, repository)) denied();
          return send(200, codeGovernance.matrix({
            repository,
            permitsRepository: repo => permitsRepo(grant, repo),
          }));
        }
        if (parts.length === 3 && threadId === 'bindings') {
          if (read) {
            if (!['workbench', 'operator', 'agent'].includes(grant.role) || (grant.role !== 'agent' && entry !== undefined)) denied();
            onlyQuery(query, ['repository']);
            const repository = query.repository === undefined ? undefined : communicationRepository(query.repository);
            if (repository === undefined) {
              if (grant.role === 'agent') denied();
            } else if (!permitsRepo(grant, repository)) denied();
            return send(200, codeGovernance.getBindings({
              repository,
              permitsRepository: repo => permitsRepo(grant, repo),
            }));
          }
          if (method !== 'POST') throw methodNotAllowed('GET, HEAD, POST');
          if (!['workbench', 'operator'].includes(grant.role) || entry !== undefined) denied();
          onlyQuery(query, []);
          const body = onlyFields(await readJson(req), [
            'repository', 'template', 'traits', 'tier', 'protectedPaths',
            'manifestPath', 'bindingVersion', 'expectedRevision', 'operationKey',
          ], '代码治理策略绑定');
          validateOperationKey(body.operationKey);
          body.repository = communicationRepository(body.repository);
          function authorize() {
            const current = authenticate(req.headers, service.grant);
            if (current.id !== grant.id || current.role !== grant.role) denied();
            if (!permitsRepo(current, body.repository)) denied();
          }
          authorize();
          return send(200, codeGovernance.putBinding(body, grant, authorize));
        }
        if (parts.length === 3 && threadId === 'waivers') {
          if (read) {
            if (!['workbench', 'operator', 'agent'].includes(grant.role) || (grant.role !== 'agent' && entry !== undefined)) denied();
            onlyQuery(query, ['repository', 'status']);
            const repository = query.repository === undefined ? undefined : communicationRepository(query.repository);
            if (repository === undefined) {
              if (grant.role === 'agent') denied();
            } else if (!permitsRepo(grant, repository)) denied();
            return send(200, codeGovernance.listWaivers({
              repository,
              status: query.status,
              permitsRepository: repo => permitsRepo(grant, repo),
            }));
          }
          if (method !== 'POST') throw methodNotAllowed('GET, HEAD, POST');
          if (!['workbench', 'operator', 'agent'].includes(grant.role) || (grant.role !== 'agent' && entry !== undefined)) denied();
          onlyQuery(query, []);
          const body = onlyFields(await readJson(req), [
            'repository', 'id', 'gateId', 'rule', 'reason', 'expiresAt', 'operationKey',
          ], '代码治理豁免申请');
          validateOperationKey(body.operationKey);
          body.repository = communicationRepository(body.repository);
          function authorize() {
            const current = authenticate(req.headers, service.grant);
            if (current.id !== grant.id || current.role !== grant.role) denied();
            if (!permitsRepo(current, body.repository)) denied();
          }
          authorize();
          return send(200, codeGovernance.proposeWaiver(body, grant, authorize));
        }
        if (parts.length === 5 && threadId === 'waivers' && ['approve', 'reject', 'revoke'].includes(requestId)) {
          if (!['workbench', 'operator'].includes(grant.role) || entry !== undefined) denied();
          if (method !== 'POST') throw methodNotAllowed('POST');
          onlyQuery(query, []);
          let waiverId;
          try { waiverId = decodeURIComponent(sub); } catch { throw notFound(); }
          if (!waiverId || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.test(waiverId)) throw notFound();
          const body = onlyFields(await readJson(req), ['repository', 'operationKey', 'note', 'signature'], '代码治理豁免审批');
          validateOperationKey(body.operationKey);
          if (body.repository !== undefined) body.repository = communicationRepository(body.repository);
          function authorize(id = waiverId) {
            const current = authenticate(req.headers, service.grant);
            if (current.id !== grant.id || current.role !== grant.role) denied();
            if (body.repository !== undefined && !permitsRepo(current, body.repository)) denied();
            const owner = codeGovernance.waiverOwner(id);
            if (owner && !permitsRepo(current, owner.toLowerCase())) denied();
          }
          authorize(waiverId);
          return send(200, codeGovernance.decideWaiver(waiverId, requestId, body, grant, authorize));
        }
        throw notFound();
      }
      if (resource === 'activity' && (parts.length === 2 || (parts.length === 3 && threadId === 'stream'))) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        if (!['operator','workbench'].includes(grant.role) || entry !== undefined) denied();
        const cursorOnly = threadId === 'stream';
        onlyQuery(query, cursorOnly ? ['repository','after'] : ['repository','limit','before']);
        if (url.searchParams.size !== Object.keys(query).length) throw communicationError(400,'invalid-query','不允许重复查询参数');
        const repository = query.repository && communicationRepository(query.repository);
        const limit = query.limit === undefined ? 50 : integerQuery(query,'limit',{min:1});
        if (limit > 100) throw communicationError(400,'invalid-limit','每页最多读取 100 个事件');
        const snapshot = () => service.activity({repository,cursorOnly,before:query.before,limit,authorize() {
          const current = authenticate(req.headers,service.grant);
          if (current.id !== grant.id || current.role !== grant.role) denied();
          return current;
        }});
        if (!cursorOnly) return send(200,snapshot());
        if (!server.listening) throw communicationError(503, 'service-closing','控制端正在关闭');
        return streamActivity(req,res,snapshot,query.after,{pollIntervalMs,heartbeatIntervalMs,subscriptions});
      }
      if (resource === 'events' && parts.length === 2) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        if (!server.listening) throw communicationError(503, 'service-closing', '控制端正在关闭');
        return streamChanges(req, res, service, query, grant, {pollIntervalMs, heartbeatIntervalMs, subscriptions});
      }
      if (resource === 'issue-drafts' && threadId === undefined) {
        if (method !== 'POST') throw methodNotAllowed('POST');
        onlyQuery(query, []);
        if (grant.role !== 'agent') denied();
        const actor = actorFor(grant, entry, 'submit-draft');
        const body = onlyFields(await readJson(req), ['repository', 'issue', 'projectId', 'containerId', 'instanceId', 'operationKey', 'expectedVersion', 'draft', 'replyTo'], '草稿提交');
        const subject = communicationThreadId(body.repository, body);
        if (!grant.scopes.some(scope => scope.repository === subject.repository && scope.threadId === subject.threadId)) denied();
        return send(200, service.submitDraft(body, actor));
      }
      if (resource === 'active-thread' && threadId === undefined) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        if (grant.role !== 'agent' || entry) denied();
        onlyQuery(query, ['replyTo', 'priorReplyTo']);
        const replyTo = query.replyTo === undefined ? undefined : integerQuery(query, 'replyTo', {min: 1});
        const priorReplyTo = query.priorReplyTo === undefined ? undefined : integerQuery(query, 'priorReplyTo', {min: 1});
        const stop = service.stopContext(grant.session, {replyTo, priorReplyTo}, actorFor(grant, undefined, 'read'));
        if (stop && !permits(grant, stop.thread.repository, stop.thread.threadId)) denied();
        return send(200, {stop});
      }
      function authorizeTarget(input) {
        const target = communicationThreadId(input.repository, input);
        if (!permits(grant, target.repository, target.threadId) &&
            (target.instanceId || !target.task || !permits(grant, target.repository, target.task))) denied();
      }
      function authorizeSubject(subject) {
        if (!permits(grant, subject.repository, subject.threadId)) denied();
      }
      if (resource === 'thread-subject' && parts.length === 2) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, ['repository', 'issue', 'task', 'projectId', 'containerId', 'instanceId']);
        if (query.issue !== undefined) query.issue = integerQuery(query, 'issue', {min: 1});
        authorizeTarget(query);
        const subject = service.resolveSubject(grant.role === 'agent' ? {...query, session: grant.session} : query);
        authorizeSubject(subject);
        return send(200, {threadId: subject.threadId});
      }
      if (resource !== 'threads') throw notFound();
      if (threadId === undefined) {
        if (read) {
          onlyQuery(query, ['repository', 'session']);
          if (query.repository && !grant.scopes.some(s => s.repository === query.repository.toLowerCase())) denied();
          if (query.session && (grant.role !== 'agent' || query.session !== grant.session)) denied();
          const threads = service.threads(query, actorFor(grant,undefined,'read'));
          return send(200,{threads:threads.filter(t => permits(grant,t.repository,t.threadId))});
        }
        if (method !== 'POST') throw methodNotAllowed('GET, HEAD, POST');
        if (grant.role !== 'operator') denied();
        const body = onlyFields(await readJson(req), ['repository','issue','task','projectId','containerId','instanceId','session'],'绑定');
        authorizeTarget(body);
        return send(200, service.bind(body, authorizeSubject));
      }
      if (!validThreadId(threadId)) throw notFound();
      if (!grant.scopes.some(s => !s.threadId || s.threadId === threadId)) denied();
      const binding = service.binding(threadId);
      if (!permits(grant,binding.repository,threadId) || (grant.role === 'agent' && binding.sessionId !== grant.session)) denied();
      if (sub === 'wakes' || sub === 'delivery-observations') {
        if (grant.role !== 'controller' || entry || parts.length !== 4) denied();
        if (read ? sub !== 'wakes' : method !== 'POST') throw methodNotAllowed(sub === 'wakes' ? 'GET, HEAD, POST' : 'POST');
        const submit = sub === 'wakes';
        onlyQuery(query, read ? ['intakeRunId','operationKey'] : []);
        const fields = ['intakeRunId','operationKey', ...(submit ? ['itemIds','claimTimeoutMs'] : ['delivery'])];
        const input = read ? query : onlyFields(await readJson(req), fields, '唤醒请求');
        if (!service.permitsControllerRun(threadId, input.intakeRunId)) denied();
        validateOperationKey(input.operationKey);
        if (!submit) return send(200, await service.recordControllerObservation(threadId, input, {role:grant.role, principal:grant.id}));
        if (!wakeGateway) throw communicationError(503,'wake-gateway-unavailable','唤醒网关未就绪');
        if (read) return send(200, {wake: wakeGateway.get(threadId, input.operationKey) ?? null});
        const result = await wakeGateway.submit(threadId, input);
        if (result?.status === 'deferred') onWakeQueued?.();
        return send(200, result);
      }
      if (sub === 're-nudge' && requestId === undefined) {
        if (!['operator','workbench'].includes(grant.role) || entry) denied();
        if (method !== 'POST') throw methodNotAllowed('POST');
        onlyQuery(query, []);
        const body = onlyFields(await readJson(req), ['operationKey','wakeKey','expectedPrincipal'], '手动重发');
        validateOperationKey(body.operationKey);
        validateOperationKey(body.wakeKey);
        if (body.expectedPrincipal !== undefined && validatePrincipal(body.expectedPrincipal) !== grant.id) {
          throw communicationError(409, 'principal-mismatch', '当前授权主体已变化，请核对原提交');
        }
        if (!wakeGateway) throw communicationError(503,'wake-gateway-unavailable','唤醒网关未就绪');
        const result = await wakeGateway.renudge(threadId, {operationKey: body.operationKey, wakeKey: body.wakeKey});
        if (result?.status === 'deferred') onWakeQueued?.();
        return send(200, result);
      }
      if (sub === 'delegations' && requestId === undefined && delegations) {
        if (grant.role !== 'agent') denied();
        if (!read && (orchestratorRoute || !legacyDispatch || method !== 'POST')) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, []);
        const actor = actorFor(grant, entry, 'delegate');
        return send(200, read ? delegations.read(threadId, actor)
          : await legacyDispatch(threadId, await readJson(req), actor));
      }
      if (sub === 'observer' && service.observer && tail === undefined) {
        onlyQuery(query, []);
        if (requestId === 'inbox' || requestId === 'resume') {
          if (grant.role !== 'agent') denied();
          const actor = actorFor(grant, entry, 'observer');
          if (requestId === 'inbox' && read) return send(200, service.observer.inbox(binding, actor));
          if (requestId === 'resume' && method === 'POST') {
            return send(200, service.observer.resume(binding, await readJson(req), actor));
          }
          throw methodNotAllowed(requestId === 'inbox' ? 'GET, HEAD' : 'POST');
        }
        if (!['operator', 'workbench'].includes(grant.role)) denied();
        if (requestId === undefined && read) return send(200, await service.observer.read(binding));
        if (requestId === 'config' && method === 'PUT') {
          return send(200, await service.observer.configure(binding, await readJson(req)));
        }
        if (requestId === undefined || requestId === 'config') {
          throw methodNotAllowed(requestId === 'config' ? 'PUT' : 'GET, HEAD');
        }
        throw notFound();
      }
      if (sub === undefined) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, []);
        const actor = actorFor(grant, undefined, 'read');
        await service.refreshMergedDelivery?.(threadId, actor);
        const payload = await service.view(threadId, actor, {grant, entry});
        if (!service.hasCodeGovernanceSummary && !payload?.codeGovernanceSummary && codeGovernance?.candidateSummary &&
            payload?.driveState?.waiting?.kind === 'merge-approval' &&
            typeof payload.driveState.waiting.sha === 'string') {
          try {
            const summary = codeGovernance.candidateSummary({
              thread: payload.thread,
              candidateSha: payload.driveState.waiting.sha,
            });
            if (summary) return send(200, { ...payload, codeGovernanceSummary: summary });
          } catch {
            // 只读扩展异常降级，不阻塞审批视图
          }
        }
        return send(200, payload);
      }
      if (sub === 'events' && requestId === undefined) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, ['after']);
        return send(200, await service.events(threadId, { after: integerQuery(query, 'after') }, actorFor(grant, undefined, 'read'), {grant, entry}));
      }
      if (sub === 'decisions' && requestId === undefined) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, ['key']);
        return send(200, service.decision(threadId, query.key, actorFor(grant, undefined, 'read')));
      }
      if (sub === 'worker-reports') {
        if (read && requestId === undefined) {
          onlyQuery(query, ['delegation']);
          return send(200, service.workerReports(threadId, query.delegation, actorFor(grant, undefined, 'read')));
        }
        if (method !== 'POST') throw methodNotAllowed('GET, HEAD, POST');
        if (grant.role !== 'agent') denied();
        onlyQuery(query, []);
        const actor = actorFor(grant, entry, 'worker-reports');
        if (requestId === undefined) return send(200, await service.collectWorkerReports(threadId, await readJson(req), actor));
        const sequence = Number(requestId);
        if (!/^[1-9]\d*$/u.test(requestId) || !Number.isSafeInteger(sequence)) throw notFound();
        if (tail === 'receipt') return send(200, service.receiveWorkerReport(threadId, sequence, await readJson(req), actor));
        if (tail === 'notice') return send(200, service.notifyWorkerReport(threadId, sequence, await readJson(req), actor,
          {observerReceipt: req.headers['x-xieshu-observer-receipt']}));
        throw notFound();
      }

      // 入口来自凭据和绑定会话，批准内容只接受决定和版本。
      if (sub === 'investigation-approvals' && requestId === undefined) {
        if (tail !== undefined) throw notFound();
        if (method !== 'POST') throw methodNotAllowed('POST');
        const actor = actorFor(grant, entry, 'investigation-approval', binding);
        onlyQuery(query, []);
        const body = await readJson(req);
        return send(200, await service.investigationApproval(threadId, body, actor));
      }

      if (['merge-approvals', 'review-risk-acceptances'].includes(sub)) {
        throw communicationError(410, 'decision-moved', '请在编排看板核对当前 Run 和完整候选 SHA 后办理');
      }

      // 线程内的写操作，answer 与 close 另带请求 ID。
      const leaf = { messages: 'POST', 'input-requests': 'POST', 'read-position': 'PUT', pause: 'POST', 'agent-stops': 'POST' };
      const nested = { answer: 'PUT', close: 'POST' };
      let action;
      if (requestId === undefined) {
        if (!(sub in leaf) || tail !== undefined) throw notFound();
        action = sub;
      } else {
        if (sub !== 'input-requests' || !(tail in nested) || !REQUEST_ID.test(requestId)) throw notFound();
        action = tail;
      }
      const expected = requestId === undefined ? leaf[action] : nested[action];
      if (expected !== method) throw methodNotAllowed(expected);
      onlyQuery(query, action === 'messages' ? ['drive'] : []);
      const actor = actorFor(grant, entry, action, binding);
      const body = await readJson(req);
      if (action === 'messages') {
        if (query.drive && (query.drive !== '1' || actor.role !== 'agent')) denied();
        if (actor.role === 'user') await service.refreshMergedDelivery?.(threadId, actor);
        const result = await service.message(threadId, body, actor, {observerReceipt: req.headers['x-xieshu-observer-receipt']});
        return send(200, query.drive ? {...result, ...service.drive(threadId, actor)} : result);
      }
      if (action === 'pause') return send(200, service.pause(threadId, body, actor));
      if (action === 'agent-stops') return send(200, service.reportStop(threadId, body, actor));
      if (action === 'input-requests') return send(200, await service.request(threadId, body, actor));
      if (action === 'answer') return send(200, await service.answer(threadId, requestId, body, actor));
      if (action === 'close') return send(200, await service.close(threadId, requestId, body, actor));
      if (!Number.isSafeInteger(body.sequence)) throw communicationError(400, 'invalid-sequence', '已读位置须为事件序号');
      return send(200, await service.confirmRead(threadId, body.sequence, actor));
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      if (status === 500) {
        console.error(error);
        return send(500, { error: '沟通接口处理失败', code: 'internal' });
      }
      const details = { ...error };
      delete details.status;
      if (status === 405 && error.allow) res.setHeader('Allow', error.allow);
      return send(status, { error: error.message, ...details });
    }
  });
  const close = server.close.bind(server);
  server.close = callback => {
    const result = close(callback);
    for (const stop of subscriptions) stop();
    return result;
  };
  return server;
}

export async function listenCommunication(service, { port = DEFAULT_COMMUNICATION_PORT, host = '127.0.0.1', ...options } = {}) {
  if (!LOOPBACK_HOSTS.includes(host)) throw new Error('控制端沟通接口只监听本机回环地址');
  const server = createCommunicationServer(service, options);
  server.listen(port, host);
  await once(server, 'listening');
  return {
    server,
    url: `http://${host}:${server.address().port}`,
    close: () => new Promise(resolve => {
      server.close(() => resolve());
      server.closeIdleConnections();
    }),
  };
}

// 命令行与会话适配器共用的客户端。参与方身份只发往本机回环地址上的控制端。
export function normalizeCommunicationApi(api) {
  const base = String(api).replace(/\/+$/, '');
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(base)) {
    throw new Error(`控制端沟通接口地址须为本机回环地址：${base}`);
  }
  return base;
}

// This client is loopback-only. Use the built-in HTTP transport so each short-lived native hook
// can start, read the local projection and exit without loading the Fetch implementation.
function requestControl(url, options, body) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, options, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.once('error', reject);
      incoming.once('end', () => resolve({status: incoming.statusCode, text: Buffer.concat(chunks).toString('utf8')}));
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

export function communicationClient(api, { timeout = 15_000, token, session } = {}) {
  const base = normalizeCommunicationApi(api);
  async function call(method, pathname, { body, actor, query, observerReceipt, deadline = timeout } = {}) {
    const parameters = query && new URLSearchParams(Object.entries(query).filter(([, value]) => value != null));
    const search = parameters?.size ? '?' + parameters : '';
    let response;
    try {
      response = await requestControl(base + '/v1' + pathname + search, {
        method,
        signal: AbortSignal.timeout(deadline),
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token && { authorization:'Bearer ' + token }),
          ...(session && { 'x-xieshu-session':session }),
          ...(actor?.entry === 'main-agent' && { 'x-xieshu-entry':'main-agent' }),
          ...(observerReceipt !== undefined && { 'x-xieshu-observer-receipt': observerReceipt }),
        },
      }, body === undefined ? undefined : JSON.stringify(body));
    } catch {
      throw communicationError(503, 'control-end-unavailable',
        `控制端沟通接口未启动或不可达（${base}）。请在可信控制树运行：xieshu daemon`);
    }
    let json;
    try { json = JSON.parse(response.text); } catch { /* A transport error may have no JSON body. */ }
    const { error, code, ...details } = json ?? {};
    if (response.status < 200 || response.status >= 300) {
      throw communicationError(response.status, code ?? 'request-failed', error ?? '沟通接口请求失败', details);
    }
    return details;
  }
  const thread = id => `/threads/${id}`;
  return {
    plan: body => call('POST','/planning/tool',{body}),
    submitWake: (id, body) => call('POST', thread(id) + '/wakes', {body}),
    getWake: async (id, query) => (await call('GET', thread(id) + '/wakes', {query})).wake,
    syncDelivery: (id, body) => call('POST', thread(id) + '/delivery-observations', {body}),
    renudge: (id, body) => call('POST', thread(id) + '/re-nudge', {body}),
    service: () => call('GET', '/service'),
    threads: (query, actor) => call('GET', '/threads', { query, actor }),
    async resolveSubject(query) {
      try {
        return await call('GET', '/thread-subject', {query});
      } catch (error) {
        if (error.status !== 404 || error.code !== 'not-found' || !query.task || query.instanceId !== undefined) throw error;
      }
      // An older controller has only the authenticated thread list. Match the stored owner before using a bare ID.
      const repository = query.repository.toLowerCase();
      const result = await call('GET', '/threads', {query: session ? {session} : {repository}});
      const legacy = result.threads.find(row => row.repository === repository && row.threadId === query.task &&
        row.task === query.task && row.issue === null);
      if (!legacy) throw communicationError(404, 'thread-not-found', '事项尚未绑定任务主会话');
      return {threadId: legacy.threadId};
    },
    bind: body => call('POST', '/threads', { body }),
    submitDraft: body => call('POST', '/issue-drafts', { body }),
    view: (id, actor) => call('GET', thread(id), { actor }),
    events: (id, after, actor) =>
      call('GET', thread(id) + '/events', { query: after === undefined ? undefined : { after }, actor }),
    activeThread: (query = {}) => call('GET', '/active-thread', {query}),
    pause: (id, body) => call('POST', thread(id) + '/pause', {body}),
    reportStop: (id, body) => call('POST', thread(id) + '/agent-stops', {body}),
    decision: (id, key) => call('GET', thread(id) + '/decisions', { query: { key } }),
    workerReports: (id, delegation) => call('GET', thread(id) + '/worker-reports', {query: {delegation}}),
    collectWorkerReports: (id, body = {}) => call('POST', thread(id) + '/worker-reports', {body}),
    receiveWorkerReport: (id, sequence, body) => call('POST', thread(id) + `/worker-reports/${sequence}/receipt`, {body}),
    notifyWorkerReport: (id, sequence, body, observerReceipt) =>
      call('POST', thread(id) + `/worker-reports/${sequence}/notice`, {body, observerReceipt}),
    // Read-only fallback for schedule guards talking to pre-V2 controllers.
    continuation: id => call('GET', thread(id) + '/continuation'),
    delegations: id => call('GET', thread(id) + '/delegations'),
    delegate: (id, body) => call('POST', thread(id) + '/delegations', { body, deadline: 195_000 }),
    observerInbox: id => call('GET', thread(id) + '/observer/inbox'),
    resumeObservation: (id, operationKey) => call('POST', thread(id) + '/observer/resume', {body: {operationKey}}),
    message: (id, body, actor, observerReceipt) => call('POST', thread(id) + '/messages', { body, actor, observerReceipt }),
    archiveNativeReply: (id, body) => call('POST', thread(id) + '/messages', {body, query: {drive: 1}}),
    request: (id, body, actor) => call('POST', thread(id) + '/input-requests', { body, actor }),
    answer: (id, requestId, body, actor) => call('PUT', thread(id) + `/input-requests/${requestId}/answer`, { body, actor }),
    close: (id, requestId, body, actor) => call('POST', thread(id) + `/input-requests/${requestId}/close`, { body, actor }),
    approveInvestigation: (id, body, actor) => call('POST', thread(id) + '/investigation-approvals', { body, actor, deadline: 195_000 }),
    confirmRead: (id, sequence, actor) => call('PUT', thread(id) + '/read-position', { body: { sequence }, actor }),
    codeGovernanceMatrix: query => call('GET', '/code-governance/matrix', { query }),
    codeGovernanceBindings: query => call('GET', '/code-governance/bindings', { query }),
    putCodeGovernanceBinding: body => call('POST', '/code-governance/bindings', { body }),
    codeGovernanceWaivers: query => call('GET', '/code-governance/waivers', { query }),
    proposeCodeGovernanceWaiver: body => call('POST', '/code-governance/waivers', { body }),
    approveCodeGovernanceWaiver: (waiverId, body) => call('POST', `/code-governance/waivers/${encodeURIComponent(waiverId)}/approve`, { body }),
    rejectCodeGovernanceWaiver: (waiverId, body) => call('POST', `/code-governance/waivers/${encodeURIComponent(waiverId)}/reject`, { body }),
    revokeCodeGovernanceWaiver: (waiverId, body) => call('POST', `/code-governance/waivers/${encodeURIComponent(waiverId)}/revoke`, { body }),
  };
}
