import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { communicationError, communicationThreadId, normalizeSessionId, validThreadId } from '../domain/communication.mjs';

const mainAgentActions = ['messages', 'answer', 'investigation-approval'];
export const SOURCE_USER_ACTIONS = Object.freeze(['answer', 'investigation-approval', 'merge-approval', 'review-risk-acceptance']);
const workbenchActions = ['read', 'messages', ...SOURCE_USER_ACTIONS];

// 旧事项按开工记录识别只读验收，新实例按绑定容器识别业务。
export function threadBusinessContext(store, thread) {
  const {projectId, containerId, instanceId, threadId, repository, issue} = thread;
  const project = projectId ?? store.projectIdentity(repository)?.projectId;
  const instance = project && (instanceId
    ? store.instance(project, containerId, instanceId)
    : store.instanceByLegacyThreadId(project, threadId));
  const container = project && (containerId ?? instance?.containerId);
  const legacyAcceptance = !instanceId && issue && store.operation(repository, threadId + '-intake')?.intakeRequest?.acceptance === 'read-only';
  const businessType = legacyAcceptance ? 'acceptance'
    : (container && store.container(project, container)?.businessType) || (issue ? 'single-pr' : 'task');
  return {businessType, ...(instance?.data.report && {acceptanceReport: instance.data.report})};
}

export const digest = token => createHash('sha256').update(token).digest('hex');
const deny = () => { throw communicationError(403,'scope-denied','接入身份未获该仓库、事项或操作授权'); };

export function credentialPath(role, identity, env) {
  const directory = env.XIESHU_COMMUNICATION_HOME || path.join(os.homedir(),'.config','xieshu','communication');
  if (!path.isAbsolute(directory)) throw Error('凭据目录需要绝对路径');
  if (role === 'controller') {
    if (!validThreadId(identity)) deny();
    return path.join(directory, 'controllers', identity, 'controller.json');
  }
  return path.join(directory, role === 'agent' ? normalizeSessionId(identity) : role) + '.json';
}

// Only the operator writes grants. A file is private to one machine principal and never contains the registry.
export function grantAccess(store, { role, repository, threadId, issue, session, api, env, userActions, planning }, {inTransaction = false} = {}) {
  const write = () => writeGrant(store, {role, repository, threadId, issue, session, api, env, userActions, planning});
  return inTransaction ? write() : store.transaction(write);
}

function writeGrant(store, { role, repository, threadId, issue, session, api, env, userActions, planning }) {
  if (!['operator','workbench','agent','reader','source','controller'].includes(role)) throw Error('未知接入角色');
  if (repository === 'global') {
    if (!['operator', 'workbench'].includes(role) || threadId || issue || session) deny();
  } else {
    const project = store.get(repository);
    if (!project || project.state === 'removed') deny();
  }
  // 存量 IM 凭据只具备普通留言权限。扩展的用户操作必须逐事项显式授权。
  if (userActions !== undefined && (role !== 'source' || !threadId || !Array.isArray(userActions) ||
      userActions.some(action => !SOURCE_USER_ACTIONS.includes(action)))) deny();
  const bound = threadId && store.communicationThread(threadId);
  if (role === 'agent') {
    session = normalizeSessionId(session);
    if (!threadId || (!bound && store.hasDeliveryReservation(threadId)) ||
        store.communicationSessionBlocker(session, {repository, threadId})) deny();
    if (bound && bound.sessionId !== session) deny();
    // An issue can authorize its original session before the draft creates a visible thread.
    if (!bound && (issue === undefined || communicationThreadId(repository, { issue }).threadId !== threadId)) deny();
  } else if (role === 'controller') {
    if (session || !issue || communicationThreadId(repository, {issue}).threadId !== threadId) deny();
  } else if (threadId && !bound) {
    deny();
  }
  if (bound && bound.repository !== repository) deny();
  const file = credentialPath(role, role === 'controller' ? threadId : session, env);
  mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  try {
    writeFileSync(file,JSON.stringify({token:randomBytes(32).toString('hex'),api,...(planning && role === 'agent' && {planning:true})}),{flag:'wx',mode:0o600});
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const credential = JSON.parse(readFileSync(file,'utf8'));
  if (credential.api !== api || !/^[0-9a-f]{64}$/.test(credential.token)) throw Error('现有凭据绑定不同接口或格式不合法');
  const key = digest(credential.token);
  const old = store.communicationGrant(key);
  if (old && (old.role !== role || old.session !== session)) deny();
  const scopes = old?.scopes ?? [];
  if (role === 'controller' && scopes.some(s => s.repository !== repository || s.threadId !== threadId)) deny();
  if (role === 'agent' && !bound) store.releaseCompletedSessionThread(session, new Date().toISOString());
  let scope = scopes.find(s => s.repository === repository && s.threadId === threadId);
  if (!scope) {
    scope = {repository, threadId};
    scopes.push(scope);
  }
  if (userActions !== undefined) scope.userActions = userActions;
  store.putCommunicationGrant(key,{ id:old?.id ?? randomBytes(12).toString('hex'),role,session,scopes });
  return {role,repository,threadId,session,file};
}

export function authenticate(headers, lookup) {
  const token = /^Bearer ([0-9a-f]{64})$/.exec(headers.authorization)?.[1];
  const grant = token && lookup(digest(token));
  if (!grant) throw communicationError(401,'credential-required','需要有效的机器凭据');
  if (grant.role === 'agent' && headers['x-xieshu-session'] !== grant.session) {
    throw communicationError(403,'wrong-session','当前原生会话与接入身份不符');
  }
  return grant;
}

export function permits(grant, repository, threadId) {
  return grant.scopes.some(s => s.repository === repository && (!s.threadId || s.threadId === threadId));
}

export function permitsGlobalConfig(grant) {
  return ['operator', 'workbench'].includes(grant.role) &&
    grant.scopes.some(scope => scope.repository === 'global' && !scope.threadId);
}

export function actorFor(grant, entry, action, thread) {
  const principal = grant.id;
  if (grant.role === 'agent') {
    if (entry === 'main-agent' && mainAgentActions.includes(action)) return {role:'user',entry,principal,session:grant.session};
    if (entry || SOURCE_USER_ACTIONS.includes(action)) deny();
    return {role:'agent',session:grant.session,principal};
  }
  if (grant.role === 'workbench' && entry === undefined && workbenchActions.includes(action)) {
    return {role:'user',entry:'workbench',principal};
  }
  if (grant.role === 'source' && entry === undefined) {
    if (action === 'messages') return {role: 'source', principal};
    if (thread && SOURCE_USER_ACTIONS.includes(action) && grant.scopes.some(scope =>
      scope.repository === thread.repository && scope.threadId === thread.threadId &&
      Array.isArray(scope.userActions) && scope.userActions.includes(action))) {
      return {role: 'source', principal};
    }
  }
  if (action === 'read') return {role:grant.role,principal};
  deny();
}

export function permitsAction(grant, entry, action, thread) {
  if (!grant) return false;
  try {
    actorFor(grant, entry, action, thread);
    return true;
  } catch (error) {
    if (error?.status === 403) return false;
    throw error;
  }
}

export function machineCredential(role, session, env) {
  const file = credentialPath(role, session, env);
  try { return JSON.parse(readFileSync(file,'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
