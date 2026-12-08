import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { communicationError, communicationThreadId, normalizeSessionId, validThreadId } from '../domain/communication.mjs';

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
export function grantAccess(store, { role, repository, threadId, issue, session, api, env }, {inTransaction = false} = {}) {
  const write = () => writeGrant(store, {role, repository, threadId, issue, session, api, env});
  return inTransaction ? write() : store.transaction(write);
}

function writeGrant(store, { role, repository, threadId, issue, session, api, env }) {
  if (!['operator','workbench','agent','reader','source','controller'].includes(role)) throw Error('未知接入角色');
  if (repository === 'global') {
    if (!['operator', 'workbench'].includes(role) || threadId || issue || session) deny();
  } else {
    const project = store.get(repository);
    if (!project || project.state === 'removed') deny();
  }
  const bound = threadId && store.communicationThread(threadId);
  if (role === 'agent') {
    session = normalizeSessionId(session);
    if (!threadId || (!bound && store.hasDeliveryReservation(threadId)) ||
        store.hasOtherAgentScope(session, {repository, threadId})) deny();
    const other = store.communicationThreadBySession(session);
    if (other && other.threadId !== threadId) deny();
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
    writeFileSync(file,JSON.stringify({token:randomBytes(32).toString('hex'),api}),{flag:'wx',mode:0o600});
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const credential = JSON.parse(readFileSync(file,'utf8'));
  if (credential.api !== api || !/^[0-9a-f]{64}$/.test(credential.token)) throw Error('现有凭据绑定不同接口或格式不合法');
  const key = digest(credential.token);
  const old = store.communicationGrant(key);
  if (old && (old.role !== role || old.session !== session)) deny();
  const scopes = old?.scopes ?? [];
  if (['agent','controller'].includes(role) && scopes.some(s => s.repository !== repository || s.threadId !== threadId)) deny();
  if (!scopes.some(s => s.repository === repository && s.threadId === threadId)) scopes.push({repository,threadId});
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

export function actorFor(grant, entry, action) {
  const principal = grant.id;
  if (grant.role === 'agent') {
    if (entry === 'main-agent' && ['messages','answer'].includes(action)) return {role:'user',entry,principal,session:grant.session};
    if (entry || action === 'answer') deny();
    return {role:'agent',session:grant.session,principal};
  }
  if (grant.role === 'workbench' && ['read','messages','answer','investigation-approval'].includes(action)) return {role:'user',entry:'workbench',principal};
  if (grant.role === 'source' && action === 'messages') return {role:'source',principal};
  if (action === 'read') return {role:grant.role,principal};
  deny();
}

export function machineCredential(role, session, env) {
  const file = credentialPath(role, session, env);
  try { return JSON.parse(readFileSync(file,'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
