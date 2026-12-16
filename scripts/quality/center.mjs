import {atomicFile} from '@xieshu-v2/quality-runtime/files';
import { architecture } from './checkout.mjs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateProtection } from './protection-policy.mjs';
import { assessmentKey, bindAssessment, bindRuleLinks, ruleLinksKey, businessBaselineFile, normalizeBusinessBaseline, normalizeVerification, normalizeExperiment,
  normalizeShadow, normalizeSnapshot, readQualityRecords } from '@xieshu-v2/quality-center/records';
import {renderOffline} from '@xieshu-v2/quality-center/offline';
import { archiveMessage, bindDelivery, deliveryKey, qualityRecordFile, recordLimits, withRecordWriter } from '@xieshu-v2/quality-center/records';
import { readDependencies } from './dependencies.mjs';

const read = async file => JSON.parse(await readFile(file, 'utf8'));
const hash = text => createHash('sha256').update(text).digest('hex');

export async function importRecords(values, log = console.log, monitor) {
  const directory = path.resolve(values.directory ?? '.xieshu/reports/engineering-quality/center');
  const pin = values['delivery-digest'];
  if (pin !== undefined && (!values.report || values.root || values.interfaces || !/^[a-f0-9]{64}$/.test(pin))) {
    throw new Error('请单独提供原始 CI 报告与独立核对的 SHA-256 摘要');
  }
  if (!values.links && !values.report && !values.business && !values.assessment && !values.verification && !values.experiment && !values.shadow && !values.offline) throw new Error('请指定 --links、--report、--business、--assessment、--verification、--experiment、--shadow 或 --offline');
  if (values.links && ['business','report','assessment','verification','experiment','shadow'].some(key=>values[key])) {
    throw new Error('请先发布基线和原始回执，再单独导入 --links');
  }
  if (values.assessment && ['business','report','verification','experiment','shadow'].some(key=>values[key])) {
    throw new Error('请先发布基线和原始回执，再单独导入 --assessment');
  }
  if (!values.report && (values.interfaces || values.root)) throw new Error('接口观测和检出目录须与 --report 一起使用');

  const pending = [];
  function store(record, key) {
    const business = record.mode === 'business-baseline';
    const repository = record.catalog?.repository ?? record.repository;
    const file = path.join(directory, business ? businessBaselineFile(record) : qualityRecordFile(repository,key));
    let json = JSON.stringify(record, null, 2) + '\n';
    // Keep the previous encoding for replay. Compact only new large records.
    if (Buffer.byteLength(json) > recordLimits.file) json = JSON.stringify(record) + '\n';
    const bytes = Buffer.byteLength(json);
    if (bytes > recordLimits.file) throw new Error('单份报告超过 1 MiB');
    const legacy = business ? null : path.join(directory,hash(key)+'.json');
    pending.push({mode:record.mode,file,legacy,json,bytes});
  }

  async function publish(fits) {
    const additions = [];
    for (const item of pending) {
      // Check old key-only names first so a retry never duplicates evidence,
      // even when all slots have been used since the original import.
      for (const file of [item.legacy,item.file].filter(Boolean)) {
        const old = await lstat(file).catch(error=>{ if (error.code !== 'ENOENT') throw error; });
        if (!old) continue;
        if (!old.isFile() || old.size !== item.bytes || await readFile(file,'utf8') !== item.json) {
          throw new Error(item.legacy ? '同一运行已有不同内容，保留原记录' : '同仓同版业务基线已有不同内容，保留原记录');
        }
        item.existing = file;
        break;
      }
      if (!item.existing) additions.push(item);
    }
    // A delivery binding and its report must both fit before writing either.
    if (additions.length && !await fits(additions.length,additions.reduce((sum,item)=>sum + item.bytes,0))) {
      throw new Error(archiveMessage);
    }
    for (const {file,json} of additions) await atomicFile(file,json,{exclusive:true});
  }

  const baseline = values.business ? normalizeBusinessBaseline(await read(values.business)) : null;
  await mkdir(directory, {recursive: true});
  if (values.report) {
    const bytes = await readFile(values.report);
    if (pin !== undefined && hash(bytes) !== pin) throw new Error('交付证据摘要不匹配');
    const receipt = normalizeSnapshot(JSON.parse(bytes));
    const {repository} = receipt.catalog;
    if (baseline && baseline.repository !== repository) throw new Error('业务基线与项目报告仓库不符');
    if (values.interfaces) receipt.observation = await read(values.interfaces);
    if (values.root) {
      const dependencies = readDependencies(values.root, repository, receipt.headSha);
      receipt.dependencies = [...dependencies, ...receipt.dependencies.filter(row => row.ecosystem && row.ecosystem !== 'npm')];
      if (repository === 'wug7077-boop/xieshu-v2') {
        receipt.architecture = architecture(values.root, repository, receipt.headSha);
      }
    }
    const normalized = normalizeSnapshot(receipt);
    const binding = pin !== undefined ? bindDelivery(normalized,pin) : null;
    store(normalized, repository + '/' + receipt.runId);
    if (binding) store(binding,deliveryKey(binding));
  }
  if (baseline) store(baseline);
  if (values.links) {
    const record = bindRuleLinks(await read(values.links), await readQualityRecords(directory), evaluateProtection);
    store(record,ruleLinksKey(record));
  }
  if (values.assessment) {
    const record = bindAssessment(await read(values.assessment), await readQualityRecords(directory));
    store(record, assessmentKey(record));
  }
  if (values.verification) {
    const record = normalizeVerification(await read(values.verification));
    store(record, 'verification/' + record.repository + '/' + record.runId);
  }
  if (values.shadow) {
    const record = normalizeShadow(await read(values.shadow));
    store(record, 'shadow/' + record.repository + '/' + record.runId);
  }
  if (values.experiment) {
    const record = normalizeExperiment(await read(values.experiment));
    store(record, JSON.stringify(record));
  }
  if (pending.length) {
    await withRecordWriter(directory,publish);
    for (const item of pending) log(item.mode,item.existing ?? item.file);
  }
  if (values.offline) {
    const records = await readQualityRecords(directory);
    if (monitor) records.monitor = monitor;
    const html = await renderOffline(records);
    const target = path.join(directory, 'index.html');
    if (await lstat(target).then(info => !info.isFile(), error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    })) throw new Error('离线页面目标必须是普通文件');
    await atomicFile(target, html);
    log(target, records.snapshots.length + ' 个轮次，' + records.issues.length + ' 份未加载');
  }
}

if (import.meta.main) {
  const {values} = parseArgs({options: {
    'delivery-digest': {type:'string'}, links: {type:'string'}, report: {type: 'string'}, business: {type: 'string'}, assessment: {type: 'string'}, interfaces: {type: 'string'}, root: {type: 'string'},
    verification: {type:'string'}, experiment: {type: 'string'}, shadow: {type: 'string'}, offline: {type: 'boolean'}, directory: {type: 'string'},
  }});
  await importRecords(values);
}
