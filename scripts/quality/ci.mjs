import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizeSnapshot, ciOrigin } from '@xieshu-v2/quality-center/records';
import { validateCatalog } from '@xieshu-v2/quality-center/catalog';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const reject = () => { throw new Error('CI 仓库、受测提交、清单、环境、轮次或分片不匹配'); };

// The CI coordinator owns the plan. Never infer the expected file set from returned shards.
export function ciPlan(input, bytes, revision) {
  const catalog = JSON.parse(bytes);
  validateCatalog(catalog, {importOnly:true});
  if (catalog.cases.some(c => c.level === 'L2' || c.level === 'L3')) {
    throw new Error('本地 CI 分片不能提供 L2 或 L3 的项目运行证据');
  }
  const {repository,head,trigger,run,runtime} = input;
  const files = [...new Set(catalog.cases.map(c => c.file))].sort();
  const shards = Number(input.shards ?? 1);
  const {delivery} = ciOrigin({trigger,shards,delivery:input.delivery});
  if (delivery && (delivery.repository !== repository || delivery.testedSha !== head)) reject();
  if (revision.dirty || repository !== revision.repository || repository !== catalog.repository ||
      head !== revision.headSha || !/^[\da-f]{40}$/.test(head) || typeof run !== 'string' ||
      !/^[\w][\w.-]{0,179}$/.test(run) || !runtime?.trim() || runtime.length > 180 ||
      shards > files.length) reject();
  return {schemaVersion:1,repository,head,trigger,run,runtime,shards,...(delivery && {delivery}),catalogDigest:digest(bytes),
    groups:Array.from({length:shards},(_,i) => files.filter((_,index) => index % shards === i))};
}

export function bindPlan(plan, bytes, revision, shard) {
  if (!isDeepStrictEqual(plan,ciPlan(plan,bytes,revision))) reject();
  if (!plan.groups[Number(shard)-1] || String(Number(shard)) !== shard) reject();
  return {plan,shard,files:plan.groups[Number(shard)-1],planDigest:digest(JSON.stringify(plan))};
}

export function shardReceipt(binding, report) {
  const {plan,shard,planDigest,files} = binding;
  if (report.runId !== plan.run || report.headSha !== plan.head || report.dirty || report.checkoutChanged ||
      report.runtime !== plan.runtime || report.catalogDigest !== plan.catalogDigest ||
      report.catalog.repository !== plan.repository ||
      !isDeepStrictEqual(report.files.map(f => f.file).sort(),files)) reject();
  for (const file of report.files) {
    const expected = report.catalog.cases.filter(c => c.file === file.file).map(c => c.id).sort();
    if (!isDeepStrictEqual(file.results.map(r => r.id).sort(),expected)) reject();
  }
  return {...report,mode:'quality-shard',shard,planDigest,trigger:plan.trigger};
}

export function mergeShards(plan, bytes, directory) {
  const revision = {repository:plan.repository,headSha:plan.head};
  if (!isDeepStrictEqual(plan,ciPlan(plan,bytes,revision))) reject();
  const entries = readdirSync(directory,{withFileTypes:true});
  if (entries.length !== plan.shards || entries.some(e => !e.isFile() || !/^[1-9]\d*\.json$/.test(e.name))) reject();
  const catalog = JSON.parse(bytes);
  const reports = plan.groups.map((_,index) => {
    const shard = String(index+1);
    const file = join(directory,shard+'.json');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 2 ** 20) reject();
    const raw = JSON.parse(readFileSync(file,'utf8'));
    const binding = bindPlan(plan,bytes,revision,shard);
    if (raw.mode !== 'quality-shard' || raw.trigger !== plan.trigger || raw.shard !== shard ||
        raw.planDigest !== binding.planDigest || raw.ci !== undefined || raw.round !== undefined) reject();
    const row = normalizeSnapshot({...raw,mode:'project-report'});
    if (!isDeepStrictEqual(row.catalog, normalizeSnapshot({...row,catalog}).catalog)) reject();
    shardReceipt(binding,row);
    return row;
  });
  // A single snapshot cannot describe shards with inconsistent inputs.
  const common = ({startedAt,files,...context}) => context;
  if (reports.some(row => !isDeepStrictEqual(common(row),common(reports[0])))) reject();
  const startedAt = reports.map(r => r.startedAt).sort()[0];
  return normalizeSnapshot({...reports[0],startedAt,files:reports.flatMap(r => r.files),
    ci:ciOrigin(plan)});
}

// The controller supplies the event. Independently match its candidate and
// base to the actual tested Git object, including reruns on a newer base.
export function verifyDeliveryCheckout(root,plan) {
  if (!plan.delivery) return;
  const {headSha,baseSha,testedSha,event} = plan.delivery;
  const git = (...args) => execFileSync('git',['--no-replace-objects',...args],{cwd:root,
    encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1'}}).trim();
  if (git('rev-parse','HEAD') !== testedSha) reject();
  if (event === 'merge_group') {
    git('merge-base','--is-ancestor',baseSha,testedSha);
  } else if (git('show','-s','--format=%P',testedSha) !== baseSha+' '+headSha) reject();
}
