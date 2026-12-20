import { readFileSync } from 'node:fs';
import { communicationSession } from '../agents/communication-session.mjs';
import { machineCredential } from './communication-access.mjs';
import { communicationClient } from './communication-http.mjs';

export async function planCommand([action,option,...extra],env = process.env) {
  const actions = ['read','history','capture','create','append','update','finalize','cancel'];
  if (!actions.includes(action) || extra.length || ![undefined,'--outline','-'].includes(option)) {
    throw Error('请使用 plan ' + actions.join('|') + ' [--outline|-]');
  }
  const session = await communicationSession(env);
  const credential = session && machineCredential('agent',session,env);
  if (!credential) throw Error('当前会话没有协枢主任务授权');
  const input = option === '-' ? JSON.parse(readFileSync(0,'utf8')) : option ? {outline:true} : {};
  return communicationClient(credential.api,{session,token:credential.token}).plan({...input,action});
}
