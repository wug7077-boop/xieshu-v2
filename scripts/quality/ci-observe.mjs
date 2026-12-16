// A separate, opt-in job. The required delivery checks neither depend on this
// artifact nor consult it when approving a candidate.
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {ciPlan,verifyDeliveryCheckout,mergeShards} from './ci.mjs';
import {checkout} from './checkout.mjs';

export function observationPlan(env,payload,bytes,revision) {
  const receipt = JSON.parse(env.RECEIPT_JSON);
  const {event,runId,attempt,repository,headSha,baseSha,testedSha} = receipt;
  const queue = event==='merge_group';
  const trigger = queue ? 'merge_group' : attempt===1 ? 'pull_request' : 'approved_retest';
  const target = queue ? payload.merge_group : payload.pull_request;
  const expectedHead = queue ? target?.head_sha : target?.head?.sha;
  const expectedBase = queue ? target?.base_sha : target?.base?.sha;
  if ((!queue && receipt.pr!==undefined && receipt.pr!==payload.number) ||
      repository!==env.GITHUB_REPOSITORY || event!==env.GITHUB_EVENT_NAME ||
      runId!==env.GITHUB_RUN_ID || String(attempt)!==env.GITHUB_RUN_ATTEMPT ||
      headSha!==expectedHead || (trigger!=='approved_retest' &&
      (testedSha!==env.GITHUB_SHA || baseSha!==expectedBase))) throw new Error('交付计划与当前事件或 CI 尝试不符');
  return ciPlan({repository,head:testedSha,trigger,run:'ci-'+runId+'-'+attempt,runtime:'Node.js '+process.version,
    delivery:{...receipt,...(!queue && {pr:payload.number})}},bytes,revision);
}

export function observe(root,env,bytes) {
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH));
  const plan = observationPlan(env,payload,bytes,checkout(root));
  verifyDeliveryCheckout(root,plan);
  const out = join(env.RUNNER_TEMP,'quality-observation');
  const receipts = join(out,'receipts');
  mkdirSync(out);mkdirSync(receipts);
  const catalog = join(out,'catalog.json'), planFile = join(out,'plan.json');
  writeFileSync(catalog,bytes);
  writeFileSync(planFile,JSON.stringify(plan));
  const result = spawnSync(process.execPath,[join(import.meta.dirname,'cli.mjs'),'collect','--catalog',catalog,
    '--ci-plan',planFile,'--shard','1','--output',join(receipts,'1.json')],{cwd:root,stdio:'inherit',env:{PATH:env.PATH,HOME:env.HOME,CI:env.CI,LANG:env.LANG}});
  if (![0,1].includes(result.status)) throw new Error('质量采集未生成可核对的回执');
  const report = mergeShards(plan,bytes,receipts);
  const artifact = JSON.stringify(report,null,2)+'\n';
  writeFileSync(join(out,'report.json'),artifact,{flag:'wx'});
  const digest = createHash('sha256').update(artifact).digest('hex');
  appendFileSync(env.GITHUB_STEP_SUMMARY,'\n质量轮次 '+plan.run+'，实测 '+plan.head+'。报告 SHA-256 为 '+digest+
    '。'+(result.status?'存在未通过用例。':'已登记用例通过。')+'仅供取证。\n');
}

if (import.meta.main) {
  const bytes = execFileSync(process.execPath,[join(import.meta.dirname,'xieshu-sample.mjs'),'--local-only']);
  observe(process.cwd(),process.env,bytes);
}
