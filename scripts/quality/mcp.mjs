// Local stdio only. The operator selects the record directory at startup.
// No tool accepts paths, commands or raw reports.
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import metadata from '@xieshu-v2/quality-center/package.json' with { type:'json' };
import { readQualityRecords } from '@xieshu-v2/quality-center/records';
import { deliveryFor, projectSnapshot, dependencyInventory, roundKind, roundLabels, scopedSnapshots,
  recordIssues, selectQualityRuns } from '@xieshu-v2/quality-center/projection';
import { businessProtection, businessSummary, regressionPlan } from '@xieshu-v2/quality-center/impact';
import { assemblyView, qualityPortfolio, registrationPlan } from '@xieshu-v2/quality-center/governance';
import {remediationBoard} from '@xieshu-v2/quality-center/remediation';
import {dataFreshness, issueTrackingPortfolio} from '@xieshu-v2/quality-center/issue-tracking';

const project = ['repository','runId','kind'];
const kindSchema = {type:'string',enum:Object.keys(roundLabels),
  description:'默认查询已核对的远程主线。显式 runId 可跨分类定位，加 kind 后须同时匹配。'};
function tool(name, description, keys, required = ['repository']) {
  return {name, description, annotations:{readOnlyHint:true,openWorldHint:false}, inputSchema:{
    type:'object', properties:Object.fromEntries(keys.map(key =>
      [key,key === 'kind' ? kindSchema : {type:'string',minLength:1,maxLength:512}])),
    additionalProperties:false, required,
  }};
}
const tools = [
  tool('quality_remediation','查询当前远程主线的整改分组、关联编排与主线验收，不接受任务写入。',['repository']),
  tool('quality_projects','按轮次类型列出各仓库的选定快照、缺证项目、巡检缺口数和共享服务。monitor 列主线接入核对，service 列守护进程心跳和巡检执行记录。',['kind'],[]),
  tool('quality_plan','查登记缺口和对应轮次的持续巡检结果。可指定 mapping、tests、source 或 dependencies 分组。',[...project,'group']),
  tool('quality_component','按稳定组件 ID 查职责、装配、行为和用例。',[...project,'component'],['repository','component']),
  tool('quality_dependencies','查询项目使用的依赖及其他使用方。可按 npm/name 等键筛选。',[...project,'dependency']),
  tool('quality_protection','查询相同仓库和受测提交的独立保护记录。空列表表示缺少证据。',project),
  tool('quality_business','查询业务保护基线、关键功能验证、退化与建议复测用例。',[...project,'component','contract','dependency']),
  tool('quality_impact','按同仓适用的对照轮次或指定组件、接口、依赖查询复测范围。',[...project,'component','contract','dependency']),
];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const identity = row => ({repository:row.catalog.repository, headSha:row.headSha, runId:row.runId,
  startedAt:row.startedAt,kind:roundKind(row),branch:row.round?.branch});

async function query(directory, name, args) {
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema || !object(args) || !schema.required.every(key => Object.hasOwn(args,key)) ||
      !Object.entries(args).every(([k,v]) => Object.hasOwn(schema.properties,k) &&
        typeof v === 'string' && v.trim() && v.length <= 512)) throw new Error('未知工具或参数不符合工具定义');
  if (args.kind !== undefined && !Object.hasOwn(roundLabels,args.kind)) throw new Error('不支持的轮次分类');
  const records = await readQualityRecords(directory);
  const {shadows,verifications,issues} = records;
  if (name==='quality_remediation') return remediationBoard(records,args.repository);
  if (name === 'quality_projects') {
    const kind = args.kind ?? 'mainline';
    const {projects,shared,missing} = qualityPortfolio(records,kind);
    const tracking = records.work || records.checkouts ? issueTrackingPortfolio(records) : null;
    return {
      kind,issues,monitor:records.monitor,service:records.service,capacity:records.capacity,
      ...(tracking ? {
        freshness: dataFreshness(records),
        developingCount: [...tracking.developingByRepo.values()].reduce((n,e)=>n+e.groups.length,0),
        pendingReviewCount: tracking.triage.pendingReviews.length,
        localMainlines: tracking.localMainlines.map(({matchedTest, ...row}) => ({...row, matchedRunId: matchedTest?.snapshot.runId ?? null})),
      } : {}),
      shared,missing,
      projects:projects.map(({snapshot,audit,patrol,mainline,counts}) => ({...identity(snapshot),mainline,counts,delivery:deliveryFor(snapshot,records),
        title:snapshot.catalog.title, business:businessSummary(snapshot,records), patrolStatus:patrol.status, findings:audit.findings.filter(f => f.state !== 'resolved').length,
        components:snapshot.catalog.components.map(c => c.id)})),
    };
  }
  const params = new URLSearchParams();
  if (args.kind) params.set('kind',args.kind);
  if (args.runId) params.set('run',args.runId);
  const {current:row,prior:previous,kind,status,mainline} = selectQualityRuns(records,args.repository,params);
  if (!row) {
    if (!args.runId && kind === 'mainline') {
      throw new Error('远程主线无可用回执（' + status + '），请查询 quality_projects 核对基准，或显式选择其他轮次');
    }
    throw new Error('找不到指定仓库或轮次');
  }
  const context = {...identity(row),mainline,delivery:deliveryFor(row,records),issues:recordIssues(records,args.repository),dirty:row.dirty,checkoutChanged:row.checkoutChanged};
  if (name === 'quality_plan') {
    const plan = registrationPlan(row,previous);
    if (args.group) {
      if (!Object.hasOwn(plan.groups,args.group)) throw new Error('未知登记分组');
      plan.groups = {[args.group]:plan.groups[args.group]};
    }
    return {...context,...plan};
  }
  if (name === 'quality_business') return {...context,...businessProtection(row,records.businessBaselines,previous,{...args,shadows})};
  if (name === 'quality_protection') {
    const checks = row.dirty || row.checkoutChanged ? [] :
      shadows.filter(s => s.repository === args.repository && s.headSha === row.headSha);
    const evidence = row.dirty || row.checkoutChanged ? [] : verifications.filter(v =>
      v.repository === args.repository && v.headSha === row.headSha && v.catalogDigest === row.catalogDigest);
    return {...context,checks,verifications:evidence};
  }
  if (name === 'quality_impact') {
    return {...context,previousRunId:previous?.runId ?? null,...regressionPlan(row,previous,args)};
  }
  if (name === 'quality_dependencies') {
    const dependencies = dependencyInventory(scopedSnapshots(records,kind),row)
      .filter(d => d.projects[0]?.repository === args.repository && (!args.dependency || d.key === args.dependency))
      .map(d => ({...d,projects:d.projects.map(p => ({...p,components:[...p.components],versions:[...p.versions]}))}));
    return {...context,dependencies};
  }
  const component = projectSnapshot(row,previous).components.find(c => c.id === args.component);
  if (!component) throw new Error('找不到指定组件');
  const contracts = (row.catalog.contracts ?? []).filter(c =>
    c.providerId === component.id || c.consumers.some(item => item.componentId === component.id));
  const assemblies = assemblyView(row).filter(a => a.members.some(m => m.componentId === component.id));
  return {...context,component,contracts,assemblies};
}

const response = (id,result) => ({jsonrpc:'2.0',id,result});
const failure = (id,code,message) => ({jsonrpc:'2.0',id,error:{code,message}});
export async function serveQuality(directory) {
  const input = createInterface({input:process.stdin,crlfDelay:Infinity});
  let initialized = false;
  async function handle(message) {
    const {id,method,params} = message ?? {};
    if (message?.jsonrpc !== '2.0' || typeof method !== 'string' ||
        !(id === undefined || typeof id === 'string' || Number.isSafeInteger(id))) {
      return failure(null,-32600,'Invalid Request');
    }
    if (id === undefined) return;
    if (method === 'ping') return response(id,{});
    if (method === 'initialize') {
      if (initialized || typeof params?.protocolVersion !== 'string') return failure(id,-32602,'Invalid initialization');
      initialized = true;
      return response(id,{protocolVersion:'2025-06-18',capabilities:{tools:{}},
        serverInfo:{name:'xieshu-quality',version:metadata.version}});
    }
    if (!initialized) return failure(id,-32002,'Server not initialized');
    if (method === 'tools/list') return response(id,{tools});
    if (method !== 'tools/call') return failure(id,-32601,'Method not found');
    try {
      const data = await query(directory, params?.name, params?.arguments === undefined ? {} : params.arguments);
      const text = JSON.stringify(data);
      if (Buffer.byteLength(text) > 2 ** 20) throw new Error('结果过大，请缩小查询范围');
      return response(id,{content:[{type:'text',text}],structuredContent:data});
    } catch (error) {
      const text = error.code ? '无法读取快照目录' : error.message;
      return response(id,{isError:true,content:[{type:'text',text}]});
    }
  }
  for await (const line of input) {
    let result;
    try { result = await handle(JSON.parse(line)); }
    catch { result = failure(null,-32700,'Parse error'); }
    if (result && !process.stdout.write(JSON.stringify(result) + '\n')) await once(process.stdout,'drain');
  }
}
