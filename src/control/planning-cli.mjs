import { readFileSync } from 'node:fs';
import { communicationSession } from '../agents/communication-session.mjs';
import { machineCredential } from './communication-access.mjs';
import { communicationClient } from './communication-http.mjs';

export async function planCommand([action,option,...extra],env = process.env,group='plan') {
  const spec=group==='spec',launch=group==='launch';
  const actions = launch ? ['list','read','history','check','create','update'] :
    spec ? ['list','read','history','sources','check','create','update'] :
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
  if (launch && (!action || action==='help')) return {
    usage:'xieshu launch '+actions.join('|')+' -，同一主任务每份 Spec 一份立项预览。只存讨论稿，绝不发布。先用 spec read、launch list/read 核对版本与原文。',
    read:'list 无输入。read/history/check 用 {id,revision?}。id 为 Spec 标识，specRevision 必须是最新轮次。',
    create:{id:'entry',baseRevision:0,specRevision:1,operationKey:'entry-launch-1',selected:['AC1'],
      title:'任务入口',goal:'能找回任务',scope:'首次登记',excluded:'派发',reason:'只需独立验收一次',
      children:[],verification:[{ac:'AC1',text:'首次发送再重开，核对卡片与原话'}],concerns:[]},
    child:{key:'B',title:'任务找回',goal:'重新打开原卡',scope:'列表定位',depends:['A'],
      items:[{id:'AC1',text:'从列表能返回同一张卡',covers:['AC1']}]},
    update:{id:'entry',baseRevision:1,specRevision:1,operationKey:'entry-launch-2',reason:'重新核对拆分'},
    notes:'children 为空是单工单，有子工单则自动保留父工单。整体 AC 直接取自 Spec。每个子工单、局部 AC 使用稳定编号，depends 只表达前置依赖。每项 verification 都要覆盖端到端结果。语义核查发现问题用 concerns:[{kind:"遗漏|越界|冲突|暂缓",text:"说明"}]，修复后传空列表。可选 solution、excluded。更新只改指定字段，列表整体替换。局部选取或换版重核 title、goal、scope、children、verification 及排除项，留意未定稿来源。先 preview:true 核对，再去掉 preview 保存。'
  };
  if (!actions.includes(action) || extra.length || ![undefined,'--outline','-'].includes(option) || (spec||launch) && option==='--outline') {
    throw Error('请使用 '+group+' ' + actions.join('|') + (spec||launch?' [-]':' [--outline|-]'));
  }
  const session = await communicationSession(env);
  const credential = session && machineCredential('agent',session,env);
  if (!credential) throw Error('当前会话没有协枢主任务授权');
  const input = option === '-' ? JSON.parse(readFileSync(0,'utf8')) : option ? {outline:true} : {};
  return communicationClient(credential.api,{session,token:credential.token}).plan({...input,action:group==='plan'?action:group+'-'+action});
}
