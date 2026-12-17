import { registerNavigation } from '@xieshu-v2/workbench-shell';
import Schema from '@deepseek-ai/schemastery';
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHandler, mount } from './http.mjs';
import { collectRepository, createGhRunner, REPOSITORY_PATTERN } from './collect.mjs';

export const name = 'xieshu-v2-ci-panorama';
export const inject = ['webServer'];

export const Config = Schema.object({
  projects: Schema.array(
    Schema.object({
      repository: Schema.string().required(),
      role: Schema.string(),
      description: Schema.string(),
      // 按 workflow 文件路径给出职责说明：摘要 + 分条要点，页面在明细卡中展示。
      workflowNotes: Schema.dict(
        Schema.object({
          summary: Schema.string(),
          items: Schema.array(Schema.string()).default([]),
        }),
      ),
    }),
  ).default([]),
  // 项目清单的持久化位置；未配置时仅在宿主内存中管理。
  stateFile: Schema.string(),
  cacheTtlSeconds: Schema.number().default(30),
  // 仅供测试注入的 gh 执行器：async (endpoint) => data。
  ghRunner: Schema.any(),
});

function errorMessage(error) {
  if (error?.stderr) {
    const match = /"message"\s*:\s*"([^"]+)"/.exec(error.stderr.toString());
    if (match) return match[1];
  }
  return error?.message ?? String(error);
}

export function createPanorama(config, registrations = async () => []) {
  const runner = config.ghRunner ?? createGhRunner();
  const ttlMs = config.cacheTtlSeconds * 1000;
  const stateFile = config.stateFile ? path.resolve(config.stateFile) : null;
  let projects = null;
  let cache = null;
  let pending = null;
  let persistSeq = 0;

  const fingerprint = items => items.map(item => [item.repository, Boolean(item.registered)].join(':')).join('|');

  function seedFor(repository) {
    const key = repository.toLowerCase();
    return config.projects.find((item) => item.repository.toLowerCase() === key);
  }

  async function persist() {
    if (!stateFile) return;
    await mkdir(path.dirname(stateFile), { recursive: true });
    const temp = stateFile + '.tmp-' + process.pid + '-' + ++persistSeq;
    await writeFile(
      temp,
      JSON.stringify(
        { projects: projects.map(({ repository, role, description, workflowNotes }) => ({ repository, role, description, workflowNotes })) },
        null,
        2,
      ) + '\n',
    );
    await rename(temp, stateFile);
  }

  async function start() {
    // 管理过的清单优先于 profile 种子；缺失或损坏时回落到种子。
    if (stateFile) {
      try {
        const saved = JSON.parse(await readFile(stateFile, 'utf8'));
        if (Array.isArray(saved.projects))
          projects = saved.projects.filter((item) => REPOSITORY_PATTERN.test(item?.repository ?? ''));
      } catch {
        // 保留 null，使用种子清单。
      }
    }
    if (!projects) projects = config.projects.map((item) => ({ ...item }));
    // 成员资格以状态文件为准；职责说明等文档跟随配置，便于随代码更新。
    projects = projects.map((item) => {
      const seed = seedFor(item.repository);
      if (!seed) return item;
      return {
        ...item,
        description: seed.description ?? item.description,
        workflowNotes: seed.workflowNotes ?? item.workflowNotes,
      };
    });
  }

  function listProjects() {
    return projects.map(({ repository, role, description, workflowNotes }) => ({
      repository,
      role: role ?? null,
      description: description ?? null,
      workflowNotes: workflowNotes ?? null,
    }));
  }

  async function refresh(items, key) {
    const fetchedAt = new Date().toISOString();
    const collected = await Promise.all(
      items.map(async (item) => {
        try {
          const data = await collectRepository(runner, item.repository, {
            role: item.role,
            description: item.description,
            workflowNotes: item.workflowNotes,
          });
          return { ...data, ...(item.registered && {registered:true}), error: null };
        } catch (error) {
          return {
            repository: item.repository,
            ...(item.registered && {registered:true}),
            role: item.role ?? null,
            description: item.description ?? null,
            workflowNotes: item.workflowNotes ?? null,
            error: errorMessage(error),
          };
        }
      }),
    );
    const value = { fetchedAt, projects: collected };
    cache = { fetchedAt: Date.now(), key, value };
    return value;
  }

  async function overview() {
    const items = new Map(projects.map(item => [item.repository.toLowerCase(),item]));
    for (const repository of await registrations()) {
      if (!REPOSITORY_PATTERN.test(repository)) continue;
      const id = repository.toLowerCase();
      items.set(id,{...items.get(id),repository,registered:true});
    }
    const snapshot = [...items.values()];
    const key = fingerprint(snapshot);
    if (cache && Date.now() - cache.fetchedAt < ttlMs && cache.key === key)
      return cache.value;
    if (pending?.key === key) return pending.promise;
    const work = {key,promise:refresh(snapshot,key)};
    pending = work;
    try {
      return await work.promise;
    } finally {
      if (work === pending) pending = null;
    }
  }

  async function addProject(repository, meta = {}) {
    if (!REPOSITORY_PATTERN.test(repository))
      throw Object.assign(new Error('仓库应为 owner/name 形式'), { status: 400 });
    if (projects.some((item) => item.repository.toLowerCase() === repository.toLowerCase()))
      throw Object.assign(new Error('项目已在清单中'), { status: 409 });
    // 配置里已有该仓库的说明时一并采用；角色以页面输入为准。
    const seed = seedFor(repository);
    const merged = {
      role: meta.role ?? seed?.role,
      description: seed?.description ?? meta.description,
      workflowNotes: seed?.workflowNotes ?? meta.workflowNotes,
    };
    // 先验证仓库可读，失败时保持原清单不变。
    const data = await collectRepository(runner, repository, merged);
    projects.push({ repository: data.repository, ...merged });
    cache = null;
    await persist();
    return data;
  }

  async function removeProject(repository) {
    const before = projects.length;
    projects = projects.filter(
      (item) => item.repository.toLowerCase() !== repository.toLowerCase(),
    );
    if (projects.length === before)
      throw Object.assign(new Error('项目不在清单中'), { status: 404 });
    cache = null;
    await persist();
  }

  return { start, listProjects, overview, addProject, removeProject };
}

export async function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('CI 全景需要本机回环地址');
  const panorama = createPanorama(config, () => ctx.get('workbenchProjects')?.repositories() ?? []);
  await panorama.start();
  ctx.effect(() => host.register({
    kind: 'prefix',
    path: mount,
    handler: createHandler(panorama, host.getOrigin(), registerNavigation(ctx, 'ci')),
  }));
  ctx.logger.info('协枢 V2 CI 全景 ' + host.getOrigin() + mount + '/');
}
