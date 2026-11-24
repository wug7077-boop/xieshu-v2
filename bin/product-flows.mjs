#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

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

function render(manifest, metadata, repository, run) {
  const candidate = manifest.revisions?.candidate;
  const result = manifest.sides?.candidate;
  const repositoryUrl = 'https://github.com/' + repository;
  const [runId, attempt] = run.split('-');
  const keys = manifest.scenarioSet;
  if (!shaPattern.test(candidate ?? '') || manifest.status !== 'passed' ||
      result?.status !== 'passed' || result.commit !== candidate || manifest.repositoryUrl !== repositoryUrl ||
      manifest.actionsUrl !== `${repositoryUrl}/actions/runs/${runId}/attempts/${attempt}` ||
      !Array.isArray(keys) || keys.length === 0 || new Set(keys).size !== keys.length) {
    throw new Error('需要与指定 GitHub 轮次匹配的成功试验清单');
  }
  const scenarios = keys.map(key => {
    if (typeof key !== 'string' || !Object.hasOwn(metadata.scenarios, key)) {
      throw new Error('场景缺少流程元数据：' + key);
    }
    const entry = metadata.scenarios[key];
    if (!idPattern.test(entry.id) || result.scenarios?.[key]?.scenario !== key ||
        result.scenarios[key].verdict !== 'passed') throw new Error('场景缺少通过证据：' + key);
    return entry;
  }).sort((left, right) => left.id.localeCompare(right.id, 'en'));
  if (new Set(scenarios.map(entry => entry.id)).size !== scenarios.length) throw new Error('场景编号重复');
  const documentRows = scenarios.map(({id, name, result, evidence}) =>
    [id, cell(name), cell(result), ['[固定试验][archive]', ...evidenceLinks(evidence)].join(' · ')]);
  const debtRows = metadata.debt.map(({title, trigger, acceptance, evidence}) =>
    [cell(title), cell(trigger), cell(acceptance), evidenceLinks(evidence).join(' · ')]);
  const count = new Set(scenarios.map(({id}) => id.slice(0, 3))).size;

  const row = values => '| ' + values.join(' | ') + ' |';
  return [
    '<!-- 从已归档的试验清单与 docs/reference/product-flows.json 自动生成 -->',
    '# 协枢 V2 产品流程与待开发项',
    '',
    `依据主线提交 \`${candidate}\` 的试验记录，${count} 个主编号、${scenarios.length} 个可执行场景均通过。[本轮归档][archive] · [自动更新的最新版][latest]`,
    '',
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
    `[archive]: ${repositoryUrl}/blob/experiment-history/runs/${candidate}/${run}/manifest.json`,
    `[latest]: ${repositoryUrl}/blob/experiment-history/docs/reference/product-flows.md`,
    '',
  ].join('\n');
}

const { values } = parseArgs({ options: {
  manifest: { type: 'string' }, repository: { type: 'string' }, run: { type: 'string' }, out: { type: 'string' },
} });
if (!values.manifest || !repositoryPattern.test(values.repository ?? '') || !runPattern.test(values.run ?? '')) {
  throw new Error('用法：node bin/product-flows.mjs --manifest <manifest.json> --repository <组织/仓库> --run <运行ID-尝试号> [--out <文件>]');
}
const [manifest, metadata] = await Promise.all([values.manifest, source].map(async filename =>
  JSON.parse(await readFile(filename, 'utf8'))));
await writeFile(values.out ?? document, render(manifest, metadata, values.repository, values.run));
