#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { deliveryScenarioBehavior } from '@xieshu-v2/experiment-trace/scenario-behavior';
import { kernelScenarios, passedKernelScenario } from '../src/lab/kernel-scenarios.mjs';

const source = new URL('../docs/reference/product-flows.json', import.meta.url);
const document = new URL('../docs/reference/product-flows.md', import.meta.url);
const shaPattern = /^[a-f0-9]{40}$/;
const repositoryPattern = /^[A-Za-z0-9][\w-]*\/[A-Za-z0-9_.-]+$/;
const runPattern = /^[1-9]\d*-[1-9]\d*$/;
const idPattern = /^S\d{2}[a-z]?$/;

function cell(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('流程表需要非空文字');
  return text.replaceAll('|', '\\|').replace(/\r?\n/g, ' ');
}

function evidenceLinks(links = []) {
  return links.map(({label, url}) => {
    if (typeof url !== 'string' || !/^https:\/\/github\.com\/[^\s<>()]+$/.test(url)) {
      throw new Error('流程证据需要 GitHub 链接');
    }
    return '[' + cell(label) + '](' + url + ')';
  });
}

function render(manifest, metadata, archive) {
  const candidate = manifest.revisions?.candidate;
  const result = manifest.sides?.candidate;
  const {repositoryUrl, actionsUrl, run} = archive ?? {};
  const keys = manifest.scenarioSet;
  if (!shaPattern.test(candidate ?? '') || manifest.status !== 'passed' ||
      result?.status !== 'passed' || result.commit !== candidate ||
      (archive && (manifest.repositoryUrl !== repositoryUrl || manifest.actionsUrl !== actionsUrl)) ||
      !Array.isArray(keys) || keys.length === 0 || new Set(keys).size !== keys.length) {
    throw new Error(archive ? '需要与指定 GitHub 轮次匹配的成功试验清单' : '需要成功试验清单');
  }
  const kernel = manifest.workflow === 'micro-orchestrator-kernel';
  if (kernel && Object.keys(kernelScenarios).some(key => !keys.includes(key))) throw new Error('微编排试验缺少必需场景');
  const scenarios = keys.map(key => {
    if (typeof key !== 'string' || !Object.hasOwn(metadata.scenarios, key)) {
      throw new Error('场景缺少流程元数据：' + key);
    }
    const entry = metadata.scenarios[key];
    if (!idPattern.test(entry.id) || result.scenarios?.[key]?.scenario !== key ||
        result.scenarios[key].verdict !== 'passed' || (kernel && !passedKernelScenario(key, result.scenarios[key]))) throw new Error('场景缺少通过证据：' + key);
    if (manifest.workflow !== 'deliveryCoreV2') return entry;
    const behavior = deliveryScenarioBehavior(key, result.scenarios[key]);
    if (behavior === 'unverified') throw new Error('场景缺少可识别的行为证据：' + key);
    return {...entry, ...(behavior === 'initial' ? entry.initialDeliveryCoreV2 : entry.deliveryCoreV2)};
  }).sort((left, right) => left.id.localeCompare(right.id, 'en'));
  if (new Set(scenarios.map(entry => entry.id)).size !== scenarios.length) throw new Error('场景编号重复');
  const documentRows = scenarios.map(({id, name, result, evidence}) =>
    [id, cell(name), cell(result), [archive ? '[固定试验][archive]' : '本地试验', ...evidenceLinks(evidence)].join(' · ')]);
  const debtRows = metadata.debt.map(({title, trigger, acceptance, evidence}) =>
    [cell(title), cell(trigger), cell(acceptance), evidenceLinks(evidence).join(' · ')]);
  const count = new Set(scenarios.map(({id}) => id.slice(0, 3))).size;

  const row = values => '| ' + values.join(' | ') + ' |';
  return [
    `<!-- 从${archive ? '已归档的' : '本地'}试验清单与 docs/reference/product-flows.json 自动生成，请勿手改 -->`,
    '# 协枢 V2 产品流程与待开发项',
    '',
    `依据${archive ? '主线' : '本地'}提交 \`${candidate}\` 的试验记录，${count} 个主编号、${scenarios.length} 个可执行场景均通过。` +
      (archive ? '[本轮归档][archive] · [自动更新的最新版][latest]' : ''),
    '',
    ...(kernel ? ['本轮在 Node.js 和临时 SQLite 上执行候选测试，Orca、GitHub 和部署响应使用本地替身。', ''] : []),
    '## 已完成的产品流程',
    '',
    '| 场景 | 流程 | 已验收行为 | 证据 |',
    '| --- | --- | --- | --- |',
    ...documentRows.map(row),
    '',
    '## 待开发的流程产品债',
    '',
    '| 待开发场景 | 当前决定与启动条件 | 首版验收 | 证据 |',
    '| --- | --- | --- | --- |',
    ...debtRows.map(row),
    '',
    ...(archive ? [
      `[archive]: ${repositoryUrl}/blob/experiment-history/runs/${candidate}/${run}/manifest.json`,
      `[latest]: ${repositoryUrl}/blob/experiment-history/docs/reference/product-flows.md`,
      '',
    ] : []),
  ].join('\n');
}

const { values } = parseArgs({ options: {
  manifest: { type: 'string' }, repository: { type: 'string' }, run: { type: 'string' }, out: { type: 'string' },
} });
const archived = values.repository !== undefined || values.run !== undefined;
if (!values.manifest || (archived && (!repositoryPattern.test(values.repository ?? '') || !runPattern.test(values.run ?? '')))) {
  throw new Error('用法：node bin/product-flows.mjs --manifest <manifest.json> [--repository <组织/仓库> --run <运行ID-尝试号>] [--out <文件>]');
}
const [manifest, metadata] = await Promise.all([values.manifest, source].map(async filename =>
  JSON.parse(await readFile(filename, 'utf8'))));
const archive = archived ? {
  repositoryUrl: 'https://github.com/' + values.repository,
  actionsUrl: 'https://github.com/' + values.repository + '/actions/runs/' + values.run.replace('-', '/attempts/'),
  run: values.run,
} : null;
const markdown = render(manifest, metadata, archive);
const target = values.out ?? (archive && document);
if (target) await writeFile(target, markdown);
else process.stdout.write(markdown);
