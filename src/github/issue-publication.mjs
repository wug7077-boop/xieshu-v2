import {api} from './api.mjs';
import {githubStatus} from './project-remote.mjs';
import {issueIdentity} from '../domain/issue-publication.mjs';
import {conflict} from '../domain/planning.mjs';

// 写请求走 gh api 的显式 POST，不能使用只读重试。关系接口接收数据库 ID，路径使用仓库内编号。
export function githubPublication(request=api) {
  const headers=['-H','Accept: application/vnd.github+json','-H','X-GitHub-Api-Version: 2026-03-10'];
  const get=(repo,path)=>request(repo,path,...headers);
  async function post(repo,path,...args) {
    try { return await request(repo,path,...headers,'--method','POST',...args); }
    catch (error) {
      const status=githubStatus(error);
      if ([401,403,404,410,422].includes(status))
        throw conflict('GitHub 拒绝写入（HTTP '+status+'），请核对仓库权限、工单内容及关系。此操作不会自动重发');
      throw error;
    }
  }
  async function pages(repo,path) {
    const rows=[];
    for(let page=1;page<=100;page++) {
      const batch=await get(repo,path+(path.includes('?')?'&':'?')+'per_page=15&page='+page);
      if (!Array.isArray(batch)) throw conflict('无法完整核对 GitHub 列表');
      rows.push(...batch);
      if (batch.length<15) return rows;
    }
    throw conflict('远端候选过多，请人工核对');
  }
  const read=(repo,n)=>get(repo,'issues/'+n);
  async function list(repo,n,kind) {
    const rows=await pages(repo,'issues/'+n+'/'+kind);
    return rows.map(i=>issueIdentity(repo,i).number);
  }
  async function parent(repo,n) {
    try {
      const p=await get(repo,'issues/'+n+'/parent');
      return issueIdentity(repo,p).number;
    } catch(error) {
      if (githubStatus(error)===404) return null;
      throw error;
    }
  }
  const blocked=(repo,n)=>list(repo,n,'dependencies/blocked_by');
  return {
    read,
    repository:repo=>get(repo,''),
    async find(repo,marker,approvedAt) {
      const since=encodeURIComponent(new Date(approvedAt-86400000).toISOString());
      const rows=await pages(repo,'issues?state=all&sort=created&direction=desc&since='+since);
      return rows.filter(i=>!i.pull_request && typeof i.body==='string' && i.body.includes(marker));
    },
    create:(repo,card)=>post(repo,'issues','-f','title='+card.title,'-f','body='+card.body),
    async relations(repo,n) {
      const p=await parent(repo,n);
      const children=await list(repo,n,'sub_issues');
      return {parent:p,children,blocked:await blocked(repo,n)};
    },
    async has(repo,edge,from,to) {
      if (edge.kind==='blocked') return (await blocked(repo,from.number)).includes(to.number);
      const p=await parent(repo,from.number);
      if (p!==null && p!==to.number) throw conflict('#'+from.number+' 已归属其他父工单');
      return p===to.number;
    },
    add:(repo,edge,from,to)=>edge.kind==='parent'?
      post(repo,'issues/'+to.number+'/sub_issues','-F','sub_issue_id='+from.id):
      post(repo,'issues/'+from.number+'/dependencies/blocked_by','-F','issue_id='+to.id),
  };
}
