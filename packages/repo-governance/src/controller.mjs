import path from 'node:path';
import { createDaemonEventProxy, createDaemonProxy } from '@xieshu-v2/daemon-client';
import { badRequest, projectCommands, validateRepository } from '@xieshu-v2/project-console';
import { buildGovernanceIssueDraft } from './issue-draft.mjs';

const SHA40_RE = /^[a-f0-9]{40}$/;
const PLAN_ID_RE = /^[a-f0-9]{64}$/;

const daemonRoutes = [
  ['GET', 'service'],
  ['GET', 'code-governance/matrix'],
  ['GET', 'code-governance/bindings'],
  ['POST', 'code-governance/bindings'],
  ['GET', 'code-governance/waivers'],
  ['POST', 'code-governance/waivers'],
  ['POST', /^code-governance\/waivers\/[^/]+\/(?:approve|reject|revoke)$/],
];

function isDaemonRoute(route) {
  return daemonRoutes.some(([, pattern]) =>
    typeof pattern === 'string' ? pattern === route : pattern.test(route),
  );
}

function errorStatus(error) {
  if (/尚未接入|尚未登记/.test(error?.message ?? '')) return 404;
  if (/无法通过 Orca|Orca 不可用|唤起 Orca/.test(error?.message ?? '')) return 503;
  if ([400, 403, 404, 409, 413, 415, 422, 502, 503].includes(error?.status)) return error.status;
  return 500;
}

export function repoGovernanceController(config = {}) {
  const {
    origin,
    repository,
    statePath,
    temporalAddress,
    cacheDir,
    enableBackgroundCacheFetch = false,
  } = config;

  if (cacheDir !== undefined && (typeof cacheDir !== 'string' || !path.isAbsolute(cacheDir))) {
    throw new Error('代码治理缓存目录须为绝对路径');
  }

  // 严格禁止向工作台子进程透传 GitHub 或操作员写凭据（入口 ② 仅拼装浏览器链接，策略写入一律经 4330 代理）。
  const commands = projectCommands(
    { repository, statePath, temporalAddress },
    {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      allowGitHub: false,
      allowOperatorCredential: false,
      configError: '多仓治理中心需要可信的协枢控制树绝对路径',
      stoppingMessage: '多仓治理中心正在停止',
      errorMessage: '多仓治理中心控制命令暂不可用',
    },
  );

  const lifecycle = new AbortController();
  const daemonOptions = {
    origin,
    ...(config.api !== undefined && { api: config.api }),
    ...(config.credentialFile !== undefined && { credentialFile: config.credentialFile }),
    signal: lifecycle.signal,
  };
  const daemonProxy = createDaemonProxy({
    ...daemonOptions,
    routes: daemonRoutes,
    label: '多仓治理中心',
  });
  const stream = createDaemonEventProxy(daemonOptions);

  let accepting = true;
  const inFlightCacheKeys = new Set();
  const backgroundTasks = new Set();

  function cacheArgs() {
    return cacheDir ? ['--cache-dir', cacheDir] : [];
  }

  function scheduleCacheBackfill(repo, commitSha) {
    if (!enableBackgroundCacheFetch || !accepting || lifecycle.signal.aborted) return false;
    if (typeof commitSha !== 'string' || !SHA40_RE.test(commitSha)) return false;
    const key = `${repo.toLowerCase()}@${commitSha}`;
    if (inFlightCacheKeys.has(key)) return false;
    inFlightCacheKeys.add(key);
    const task = Promise.resolve()
      .then(() => commands.run(['code-governance', 'cache-fetch', repo, commitSha, ...cacheArgs()]))
      .catch(() => null)
      .finally(() => {
        inFlightCacheKeys.delete(key);
        backgroundTasks.delete(task);
      });
    backgroundTasks.add(task);
    return true;
  }

  function requireSameOriginWrite(requestOrigin) {
    if (!requestOrigin || requestOrigin !== origin) {
      return { status: 403, body: { error: '请从当前工作台操作' } };
    }
    return null;
  }

  async function handleLocalFix(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      badRequest('请提供有效的本机修复参数');
    }
    const { action } = body;
    if (action === 'git-hooks-install') {
      if (body.confirmed !== true) badRequest('请确认安装项目级 Git 钩子');
      const repo = validateRepository(body.repository);
      const current = await commands.run(['git-hooks', 'status', repo]);
      if (current?.status === 'conflict' || current?.installation?.conflict) {
        return {
          status: 409,
          body: {
            code: 'external-hook-conflict',
            error: '检测到外部 core.hooksPath 或 .git/hooks 冲突，协枢绝不强覆盖，请先人工核对清理',
            detail: current.reason,
            forceOverwriteBlocked: true,
          },
        };
      }
      const installed = await commands.run(['git-hooks', 'install', repo]);
      return { status: 200, body: { action, repository: repo, result: installed } };
    }

    if (action === 'injection-plan' || action === 'injection-apply') {
      let target;
      if (body.scope === 'user' && body.repository === undefined) target = '--user';
      else if (body.scope === 'project') target = validateRepository(body.repository);
      else badRequest('请选择项目作用域（project）或本机共享底座（user）');

      if (action === 'injection-plan') {
        const plan = await commands.run(['injection', 'plan', target]);
        return { status: 200, body: { action, scope: body.scope, plan } };
      }
      if (body.confirmed !== true) badRequest('请确认执行本机注入同步');
      if (typeof body.planId !== 'string' || !PLAN_ID_RE.test(body.planId)) {
        badRequest('请先预览并确认完整 64 位注入计划 ID');
      }
      const applied = await commands.run(['injection', 'apply', target, '--plan-id', body.planId]);
      const blockers = Array.isArray(applied?.blockers) ? applied.blockers : [];
      const results = Array.isArray(applied?.results) ? applied.results : [];
      const failed = results.filter(item => item?.status === 'failed');
      if (applied?.expired || blockers.length > 0 || applied?.positionBlocker) {
        const blockerSummary = blockers
          .map(b => [b.repository ?? b.id ?? b.scope, Array.isArray(b.reasons) ? b.reasons.join('、') : b.reason].filter(Boolean).join('：'))
          .filter(Boolean)
          .join('；');
        return {
          status: 409,
          body: {
            action,
            scope: body.scope,
            code: applied?.expired ? 'injection-plan-expired' : 'injection-blocked',
            error: applied?.expired
              ? '注入预览计划已过期，未执行，请重新预览后再同步'
              : (blockerSummary ? `本机注入同步存在阻断项，未执行：${blockerSummary}` : '本机注入同步存在阻断项，未执行'),
            result: applied,
          },
        };
      }
      if (failed.length > 0) {
        const detail = failed.map(item => `${item.id ?? '未知项'}${item.reason ? `（${item.reason}）` : ''}`).join('、');
        return {
          status: 422,
          body: {
            action,
            scope: body.scope,
            code: 'injection-apply-failed',
            error: `本机注入同步失败 ${failed.length} 项：${detail}`,
            result: applied,
          },
        };
      }
      return { status: 200, body: { action, scope: body.scope, result: applied } };
    }

    badRequest('不支持的本机修复动作');
  }

  async function handleOrcaLaunch(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      badRequest('请提供有效的 Orca 唤起参数');
    }
    if (body.confirmed !== true) badRequest('请确认唤起本仓原生 Orca 会话');
    const repo = validateRepository(body.repository);
    if (typeof body.commitSha !== 'string' || !SHA40_RE.test(body.commitSha)) badRequest('请重新核验并确认完整提交号');
    if (!Array.isArray(body.itemIds) || body.itemIds.length === 0) {
      badRequest('请至少勾选一条待治理欠账项');
    }
    const result = await commands.run(
      ['code-governance', 'launch-orca', repo],
      {
        commitSha: body.commitSha,
        itemIds: body.itemIds,
        items: Array.isArray(body.items) ? body.items : [],
        ...(typeof body.agent === 'string' && body.agent.trim() ? { agent: body.agent.trim() } : {}),
      },
    );
    return { status: 200, body: result };
  }

  async function proxy({ route, search = '', method, origin: requestOrigin, readJson }) {
    if (!accepting) {
      return { status: 503, body: { error: '多仓治理中心正在停止' } };
    }

    if (isDaemonRoute(route)) {
      return daemonProxy({ route, search, method, origin: requestOrigin, readJson });
    }

    const read = method === 'GET' || method === 'HEAD';
    const params = new URLSearchParams(search);

    try {
      if (route === 'overview') {
        if (!read) return { status: 405, allow: 'GET, HEAD', body: { error: '此入口仅供读取' } };
        const data = await commands.run(['code-governance', 'overview', '--skip-remote', ...cacheArgs()]);
        for (const row of data.repositories ?? []) {
          if (row.commitSha && row.ciReceipt?.status === 'miss') {
            if (scheduleCacheBackfill(row.repository, row.commitSha)) {
              row.ciReceipt.status = 'fetching';
            }
          }
        }
        return { status: 200, body: data };
      }

      if (route === 'detail') {
        if (!read) return { status: 405, allow: 'GET, HEAD', body: { error: '此入口仅供读取' } };
        const repo = validateRepository(params.get('repository'));
        const data = await commands.run(['code-governance', 'detail', repo, '--skip-remote', ...cacheArgs()]);
        if (data.commitSha && data.ciReceipt?.status === 'miss') {
          if (scheduleCacheBackfill(data.repository, data.commitSha)) {
            data.ciReceipt.status = 'fetching';
          }
        }
        return { status: 200, body: data };
      }

      if (route === 'issue-draft') {
        if (method !== 'POST') return { status: 405, allow: 'POST', body: { error: '此入口仅支持 POST' } };
        const originDenied = requireSameOriginWrite(requestOrigin);
        if (originDenied) return originDenied;
        const body = await readJson();
        return { status: 200, body: buildGovernanceIssueDraft(body) };
      }

      if (route === 'local-fix') {
        if (method !== 'POST') return { status: 405, allow: 'POST', body: { error: '此入口仅支持 POST' } };
        const originDenied = requireSameOriginWrite(requestOrigin);
        if (originDenied) return originDenied;
        const body = await readJson();
        return await handleLocalFix(body);
      }

      if (route === 'orca-launch') {
        if (method !== 'POST') return { status: 405, allow: 'POST', body: { error: '此入口仅支持 POST' } };
        const originDenied = requireSameOriginWrite(requestOrigin);
        if (originDenied) return originDenied;
        const body = await readJson();
        return await handleOrcaLaunch(body);
      }

      return { status: 404, body: { error: '路径不存在' } };
    } catch (error) {
      const status = errorStatus(error);
      return {
        status,
        body: {
          error: status === 500 ? '多仓治理中心暂不可用' : error.message,
          ...(error?.code && { code: error.code }),
        },
      };
    }
  }

  async function dispose() {
    accepting = false;
    lifecycle.abort();
    await Promise.allSettled([...backgroundTasks]);
    await commands.dispose();
  }

  return { proxy, stream, dispose };
}
