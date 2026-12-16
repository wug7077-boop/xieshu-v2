import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as agentProfiles from '@xieshu-v2/agent-profiles';
import * as ci from '@xieshu-v2/ci-panorama';
import * as communication from '@xieshu-v2/communication';
import * as containerConfig from '@xieshu-v2/container-config';
import * as diagnostics from '@xieshu-v2/gate-diagnostics';
import * as governance from '@xieshu-v2/document-governance';
import ExperimentRecords from '@xieshu-v2/experiment-records';
import ExperimentRunner from '@xieshu-v2/experiment-runner';
import * as workbench from '@xieshu-v2/experiment-workbench';
import * as investigations from '@xieshu-v2/investigations';
import * as observer from '@xieshu-v2/issue-observer';
import * as orchestration from '@xieshu-v2/orchestration-board';
import * as precommit from '@xieshu-v2/precommit-workbench';
import * as projectAdmin from '@xieshu-v2/project-admin';
import * as quality from '@xieshu-v2/quality-center';
import * as repoGovernance from '@xieshu-v2/repo-governance';
import * as worktrees from '@xieshu-v2/worktrees';

// Isolate the host, project state and report directory from the user's workbench.
export async function startWorkbenchHost(profile) {
  const repository = await mkdtemp(path.join(os.tmpdir(), 'xieshu-navigation-'));
  const ctx = new Context();
  async function dispose() {
    try {
      await ctx.fiber.dispose();
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  }
  const projectConfig = { repository, statePath: path.join(repository, 'projects.sqlite') };
  const bundles = new Map([
    ['@xieshu-v2/agent-profiles', [agentProfiles, {}]],
    ['@xieshu-v2/ci-panorama', [ci, { projects: [] }]],
    ['@xieshu-v2/communication', [communication, {}]],
    ['@xieshu-v2/container-config', [containerConfig, {}]],
    ['@xieshu-v2/document-governance', [governance, projectConfig]],
    ['@xieshu-v2/gate-diagnostics', [diagnostics, projectConfig]],
    ['@xieshu-v2/experiment-records', [ExperimentRecords, { repository, roots: [repository] }]],
    ['@xieshu-v2/experiment-runner', [ExperimentRunner, { repository }]],
    ['@xieshu-v2/experiment-workbench', [workbench]],
    ['@xieshu-v2/investigations', [investigations, projectConfig]],
    ['@xieshu-v2/issue-observer', [observer, {}]],
    ['@xieshu-v2/orchestration-board', [orchestration, {}]],
    ['@xieshu-v2/precommit-workbench', [precommit, projectConfig]],
    ['@xieshu-v2/project-admin', [projectAdmin, projectConfig]],
    ['@xieshu-v2/quality-center', [quality, { directory: path.join(repository, 'center') }]],
    ['@xieshu-v2/repo-governance', [repoGovernance, projectConfig]],
    ['@xieshu-v2/worktrees', [worktrees, projectConfig]],
  ]);
  const fibers = new Map();
  const mount = async (bundle) => {
    if (!bundles.has(bundle)) throw new Error('未登记本机工作台插件 ' + bundle);
    fibers.set(bundle, await ctx.plugin(...bundles.get(bundle)));
  };
  try {
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    for (const bundle of profile.dsh.profile.bundles) await mount(bundle);
    return { origin: ctx.webServer.getOrigin(), repository, mount, fibers, ctx, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
