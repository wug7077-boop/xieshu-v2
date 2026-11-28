import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { command, orca, sourceRepo } from '../agents/native-orca.mjs';
import { writerWorkspace } from '../agents/workspace-writer.mjs';
import { standInDirectory } from './gate-smoke.mjs';
import { gateCatalogEntry, loadGateProviders, overallStatus, timings, vocabulary } from './gate-providers/index.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

const accepted = row => row && ['active', 'paused'].includes(row.state);

export async function gateCatalog() {
  return {generatedAt: new Date().toISOString(), timings, vocabulary, gates: (await loadGateProviders()).map(gateCatalogEntry),
    note: '目录从已加载的 provider 生成；待接入和加载失败的能力不会显示为健康。'};
}

export async function gateProjects(statePath) {
  if (!statePath || !existsSync(statePath)) return [];
  const store = openProjectStore(statePath, {readOnly: true});
  try {
    return store.projects().filter(accepted).map(row => ({
      repository: row.profile.repository, state: row.state, onboardPlan: row.onboardPlan,
    }));
  } finally { store.close(); }
}

export async function gateWorktrees(statePath, repository) {
  if (!statePath || !existsSync(statePath)) return [];
  const store = openProjectStore(statePath, {readOnly: true});
  try {
    const registration = store.get(repository);
    if (!accepted(registration)) return [];
    const {profile} = registration;
    const repo = await sourceRepo(profile.repository, command);
    const {result} = await orca(command, ['worktree', 'list', '--repo', 'id:' + repo.id], repo.path);
    if (!Array.isArray(result.worktrees) || result.truncated) throw new Error('未能完整读取项目工作树');
    return result.worktrees.filter(tree => tree.repoId === repo.id &&
      tree.projectId === 'github:' + profile.repository && tree.identity?.key?.startsWith('wt2:') &&
      tree.branch?.startsWith('refs/heads/') && tree.branch !== 'refs/heads/' + profile.baseBranch)
      .map(tree => ({identity: tree.identity.key, name: tree.displayName, branch: tree.branch.slice('refs/heads/'.length)}));
  } finally { store.close(); }
}

export async function gateHealth(statePath, repository, identity, id) {
  const generatedAt = new Date().toISOString();
  const missing = {generatedAt, repository, identity, status: 'unavailable', statusLabel: vocabulary.status.unavailable, detail: '项目尚无已验收的登记', gates: {}};
  if (!statePath || !existsSync(statePath)) return missing;
  const store = openProjectStore(statePath, {readOnly: true});
  try {
    const registration = store.get(repository);
    if (!accepted(registration)) return missing;
    let tree, resource;
    try { ({tree, resource} = await writerWorkspace(registration.profile, identity, command)); }
    catch (error) {
      return {generatedAt, repository, identity, status: 'unknown', statusLabel: vocabulary.status.unknown,
        detail: '无法解析绑定的 Orca 工作树：' + error.message, gates: {}};
    }
    const context = {statePath, registration, tree, identity, resource, run: command,
      readOperation: id => store.operation(repository, id), address: process.env.TEMPORAL_ADDRESS};
    const results = {};
    for (const gate of await loadGateProviders()) {
      if ((id && gate.id !== id) || gate.status === 'pending') continue;
      try {
        results[gate.id] = gate.health ? await gate.health(context)
          : {status: 'unavailable', detail: gate.reason ?? '该 provider 尚无健康诊断能力'};
      } catch (error) {
        results[gate.id] = {status: 'error', detail: '健康探针故障：' + error.message};
      }
      const row = results[gate.id];
      results[gate.id] = {...row, statusLabel: vocabulary.status[row?.status]};
    }
    const status = results[id]?.status ?? overallStatus(results);
    return {generatedAt, repository, identity, worktree: tree.path,
      scope: '只读读取项目登记、Orca 工作树、交卷自检 Hook 配置、Git 与适用的 Temporal 历史',
      status, statusLabel: vocabulary.status[status], gates: results};
  } finally { store.close(); }
}

/** 隔离冒烟：每个 provider 在自己的临时夹具中执行，外部调用经过替身并留下台账。 */
export async function gateSmoke(id) {
  const gates = await loadGateProviders();
  const selected = gates.filter(gate => gate.smoke && (id === undefined || gate.id === id));
  if (!selected.length) {
    return {generatedAt: new Date().toISOString(), verdict: 'unsupported', gates: {},
      detail: id ? '未找到该门禁的冒烟实现' : '没有可冒烟的门禁'};
  }
  const standIns = await standInDirectory();
  const results = {};
  try {
    for (const gate of selected) {
      try { results[gate.id] = await gate.smoke({standIns}); }
      catch (error) { results[gate.id] = {verdict: 'error', detail: '冒烟探针故障：' + error.message}; }
    }
  } finally {
    await rm(standIns, {recursive: true, force: true});
  }
  const verdicts = Object.values(results).map(row => row.verdict);
  return {generatedAt: new Date().toISOString(),
    verdict: verdicts.includes('error') ? 'error' : verdicts.includes('failed') ? 'failed' : 'passed',
    scope: '隔离夹具；外部写入使用本地替身', gates: results};
}

/** CLI 入口；登记文件只读打开。 */
export async function gateDiagnose(action, args = {}) {
  if (action === 'catalog') return gateCatalog();
  if (action === 'smoke') return gateSmoke(args.id);
  const statePath = args.statePath ?? await projectStorePath({required: false});
  if (action === 'projects') return gateProjects(statePath);
  if (action === 'worktrees') return gateWorktrees(statePath, args.repository);
  if (action === 'health') return gateHealth(statePath, args.repository, args.identity, args.id);
  throw new Error('未知门禁诊断操作');
}
