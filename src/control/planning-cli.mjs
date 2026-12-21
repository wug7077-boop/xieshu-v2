import { readFileSync } from 'node:fs';
import { communicationSession } from '../agents/communication-session.mjs';
import { machineCredential } from './communication-access.mjs';
import { communicationClient } from './communication-http.mjs';

export async function planCommand([action,option,...extra],env = process.env,group='plan') {
  const spec=group==='spec';
  const actions = spec ? ['list','read','history','sources','check','create','update'] :
    ['read','history','capture','create','append','update','finalize','cancel'];
  if (spec && (!action || action==='help')) return {
    usage:'xieshu spec '+actions.join('|')+' -，从标准输入读 JSON。list 不需要输入。仅保存讨论草稿，不发布或开工。',
    read:'read/history/check/sources 用 {id,revision?}，sources 可带 ac。先 plan read --outline 和 plan read - 回读相关原文。',
    create:{id:'entry',baseRevision:0,operationKey:'entry-create-1',title:'统一入口',goal:'用户目标',scope:'本期范围',
      excluded:'明确排除',solution:'可选技术建议',findings:'已核实的现状、缺口与证据边界',questions:'待核实事项',deferred:'暂缓项及理由',
      items:[{text:'一个可独立判断的结果',sources:[{document:'main',revision:1,quote:'本任务的精确原句'}],
        reason:'推导理由',constraint:'项目约束',counterexample:'不通过的反例',evidence:'实际证据或未验证说明'}]},
    update:{id:'entry',baseRevision:1,operationKey:'entry-change-2',items:[{id:'AC1',text:'修改后的要求'}]},
    notes:'可用 preview:true 先校验，再去掉 preview 提交。新增项省略 id，修改按编号合并，删除用 remove:["AC2"]。sources 可多条，重名时加 section 或扩大原句，讨论依据用 {messageId,quote}。更新要求时核对推导和证据是否仍适用。可附 baseline 完整 SHA、requestMessageId 用户消息编号。'
  };
  if (!actions.includes(action) || extra.length || ![undefined,'--outline','-'].includes(option) || spec && option==='--outline') {
    throw Error('请使用 '+group+' ' + actions.join('|') + (spec?' [-]':' [--outline|-]'));
  }
  const session = await communicationSession(env);
  const credential = session && machineCredential('agent',session,env);
  if (!credential) throw Error('当前会话没有协枢主任务授权');
  const input = option === '-' ? JSON.parse(readFileSync(0,'utf8')) : option ? {outline:true} : {};
  return communicationClient(credential.api,{session,token:credential.token}).plan({...input,action:spec?'spec-'+action:action});
}
