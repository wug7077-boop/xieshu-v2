import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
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
import * as repoGovernance from '@xieshu-v2/repo-governance';
import * as worktrees from '@xieshu-v2/worktrees';
import agentProfilesProfile from '../profiles/dsh/agent-profiles.json' with { type: 'json' };
import communicationProfile from '../profiles/dsh/communication.json' with { type: 'json' };
import containerConfigProfile from '../profiles/dsh/container-config.json' with { type: 'json' };
import documentGovernanceProfile from '../profiles/dsh/document-governance.json' with { type: 'json' };
import experiment from '../profiles/dsh/experiment.json' with { type: 'json' };
import gateDiagnosticsProfile from '../profiles/dsh/gate-diagnostics.json' with { type: 'json' };
import observe from '../profiles/dsh/observe.json' with { type: 'json' };
import observerProfile from '../profiles/dsh/observer.json' with { type: 'json' };
import orchestrationProfile from '../profiles/dsh/orchestration.json' with { type: 'json' };
import precommitProfile from '../profiles/dsh/precommit.json' with { type: 'json' };
import projectAdminProfile from '../profiles/dsh/project-admin.json' with { type: 'json' };
import repoGovernanceProfile from '../profiles/dsh/repo-governance.json' with { type: 'json' };

const defaultPages = [
  '/xieshu/experiments/',
  '/xieshu/experiments/deliveries',
  '/xieshu/investigations/',
  '/xieshu/worktrees/',
  '/xieshu/agents/',
  '/xieshu/config/',
  '/xieshu/ci/',
  '/xieshu/communication/',
  '/xieshu/observer/',
  '/xieshu/orchestration/',
  '/xieshu/repo-governance/',
];
const optionalPages = [
  ['@xieshu-v2/gate-diagnostics', '/xieshu/gate-diagnostics/'],
  ['@xieshu-v2/project-admin', '/xieshu/projects/'],
];
const allPages = [...defaultPages, ...optionalPages.map(([, page]) => page)];

async function startHost(t, profile) {
  const repository = await mkdtemp(path.join(os.tmpdir(), 'xieshu-navigation-'));
  const ctx = new Context();
  t.after(async () => {
    try {
      await ctx.fiber.dispose();
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });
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
    ['@xieshu-v2/repo-governance', [repoGovernance, projectConfig]],
    ['@xieshu-v2/worktrees', [worktrees, projectConfig]],
  ]);
  const fibers = new Map();
  const mount = async (bundle) => {
    fibers.set(bundle, await ctx.plugin(...bundles.get(bundle)));
  };
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  for (const bundle of profile.dsh.profile.bundles) await mount(bundle);
  return { origin: ctx.webServer.getOrigin(), mount, fibers };
}

async function assertNavigation(origin, available) {
  for (const page of allPages) {
    const response = await fetch(origin + page);
    const html = await response.text();
    if (!available.includes(page)) {
      assert.equal(response.status, 404, page);
      continue;
    }
    assert.equal(response.status, 200, page);
    const menu = /<nav\b[^>]*aria-label="工作台导航"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
    assert.ok(menu, page + ' should render a sidebar menu');
    const links = [...menu[1].matchAll(/<a\b([^>]*)>/g)].map(([, attrs]) => ({
      href: /\bhref="([^"]+)"/.exec(attrs)?.[1],
      current: /\baria-current="page"/.test(attrs),
    }));
    assert.deepEqual(links.map(({ href }) => href).sort(), available.toSorted(), page);
    assert.deepEqual(links.filter(({ current }) => current).map(({ href }) => href), [page], page);
  }
}

for (const [name, profile] of Object.entries({ observe, experiment })) {
  test(`the default ${name} profile only links to its mounted pages`, async (t) => {
    const { origin } = await startHost(t, profile);
    await assertNavigation(origin, defaultPages);
    // Sidebar has a single 「治理中心」 governance navigation entry, no independent 文档治理 or 门禁管理 entries.
    const rgHtml = await (await fetch(origin + '/xieshu/repo-governance/')).text();
    const menu = /<nav\b[^>]*aria-label="工作台导航"[^>]*>([\s\S]*?)<\/nav>/.exec(rgHtml)[1];
    assert.match(menu, /href="\/xieshu\/repo-governance\/"[^>]*>.*治理中心<\/a>/);
    assert.doesNotMatch(menu, /\/xieshu\/governance\//);
    assert.doesNotMatch(menu, /\/xieshu\/precommit\//);
    assert.doesNotMatch(menu, />文档治理</);
    assert.doesNotMatch(menu, />门禁管理</);
    // Legacy /xieshu/governance/ redirects 308 -> /xieshu/repo-governance/
    for (const legacy of ['/xieshu/governance', '/xieshu/governance/']) {
      for (const method of ['GET', 'HEAD']) {
        const res = await fetch(origin + legacy, { method, redirect: 'manual' });
        assert.equal(res.status, 308, `${name} ${method} ${legacy}`);
        assert.equal(res.headers.get('location'), '/xieshu/repo-governance/');
      }
    }
    for (const suffix of ['', '/', '/worktrees?repository=acme%2Fdemo', '/investigations?repository=acme%2Fdemo']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await fetch(origin + '/xieshu/flow-plugins' + suffix, {method, redirect: 'manual'});
        assert.equal(response.status, 404, method + ' ' + suffix);
        assert.equal(response.headers.get('location'), null);
      }
    }
  });
}

for (const [profile, page] of [
  [agentProfilesProfile, '/xieshu/agents/'],
  [communicationProfile, '/xieshu/communication/'],
  [documentGovernanceProfile, '/xieshu/repo-governance/'],
  [gateDiagnosticsProfile, '/xieshu/gate-diagnostics/'],
  [observerProfile, '/xieshu/observer/'],
  [orchestrationProfile, '/xieshu/orchestration/'],
  [precommitProfile, '/xieshu/precommit/'],
  [projectAdminProfile, '/xieshu/projects/'],
  [repoGovernanceProfile, '/xieshu/repo-governance/'],
]) {
  test(`the ${profile.name} serves its standalone page`, async t => {
    const {origin} = await startHost(t, profile);
    await assertNavigation(origin, [page]);
    if (profile === documentGovernanceProfile || profile === repoGovernanceProfile) {
      const res = await fetch(origin + '/xieshu/governance/', { redirect: 'manual' });
      assert.equal(res.status, 308);
      assert.equal(res.headers.get('location'), '/xieshu/repo-governance/');
    }
  });
}

test('precommit standalone profile serves /xieshu/precommit/ without adding an independent sidebar menu item', async t => {
  const { origin } = await startHost(t, precommitProfile);
  const res = await fetch(origin + '/xieshu/precommit/');
  assert.equal(res.status, 200);
  const html = await res.text();
  const menu = /<nav\b[^>]*aria-label="工作台导航"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
  assert.ok(menu);
  assert.doesNotMatch(menu[1], /\/xieshu\/precommit\//);
  assert.doesNotMatch(menu[1], />门禁管理</);
});

test('document-governance and repo-governance share /xieshu/governance/ 308 redirect cleanly across mount/dispose order', async t => {
  const { origin, mount, fibers } = await startHost(t, observe);
  await mount('@xieshu-v2/document-governance');
  await assertNavigation(origin, defaultPages);
  assert.equal((await fetch(origin + '/xieshu/governance/', { redirect: 'manual' })).status, 308);

  await fibers.get('@xieshu-v2/repo-governance').dispose();
  assert.equal((await fetch(origin + '/xieshu/governance/', { redirect: 'manual' })).status, 308);

  await fibers.get('@xieshu-v2/document-governance').dispose();
  assert.equal((await fetch(origin + '/xieshu/governance/', { redirect: 'manual' })).status, 404);
});

test('the container-config profile links to Agent config only while it is mounted', async t => {
  const { origin, mount, fibers } = await startHost(t, containerConfigProfile);
  await assertNavigation(origin, ['/xieshu/config/']);
  const page = async () => (await fetch(origin + '/xieshu/config/')).text();
  assert.match(await page(), /需要装配 Agent 配置插件/);
  await mount('@xieshu-v2/agent-profiles');
  await assertNavigation(origin, ['/xieshu/config/', '/xieshu/agents/']);
  assert.match(await page(), /class="agents-note">[^<]*<a href="\/xieshu\/agents\/">Agent 配置/);
  await fibers.get('@xieshu-v2/agent-profiles').dispose();
  assert.doesNotMatch(await page(), /href="\/xieshu\/agents\/"/);
});

test('sidebar links follow plugin mounts and disposals on their own host', async (t) => {
  const { origin, mount, fibers } = await startHost(t, observe);
  const otherHost = await startHost(t, experiment);
  const available = [...defaultPages];
  for (const [bundle, page] of optionalPages) {
    await mount(bundle);
    available.push(page);
    await assertNavigation(origin, available);
  }
  await assertNavigation(otherHost.origin, defaultPages);

  await fibers.get('@xieshu-v2/experiment-workbench').dispose();
  await assertNavigation(origin, available.filter((page) => !page.startsWith('/xieshu/experiments/')));
  await mount('@xieshu-v2/experiment-workbench');

  await fibers.get('@xieshu-v2/ci-panorama').dispose();
  await assertNavigation(origin, available.filter((page) => page !== '/xieshu/ci/'));
  await mount('@xieshu-v2/ci-panorama');

  for (const key of ['worktrees', 'investigations']) {
    const bundle = '@xieshu-v2/' + key;
    await fibers.get(bundle).dispose();
    await assertNavigation(origin, available.filter((page) => page !== '/xieshu/' + key + '/'));
    await mount(bundle);
    await assertNavigation(origin, available);
  }

  await fibers.get('@xieshu-v2/agent-profiles').dispose();
  await assertNavigation(origin, available.filter((page) => page !== '/xieshu/agents/'));
  await mount('@xieshu-v2/agent-profiles');

  await fibers.get('@xieshu-v2/container-config').dispose();
  await assertNavigation(origin, available.filter((page) => page !== '/xieshu/config/'));
  await mount('@xieshu-v2/container-config');

  await fibers.get('@xieshu-v2/communication').dispose();
  await assertNavigation(origin, available.filter((page) => page !== '/xieshu/communication/'));
  await mount('@xieshu-v2/communication');

  await fibers.get('@xieshu-v2/issue-observer').dispose();
  await assertNavigation(origin, available.filter((page) => page !== '/xieshu/observer/'));
  await mount('@xieshu-v2/issue-observer');

  await fibers.get('@xieshu-v2/orchestration-board').dispose();
  await assertNavigation(origin, available.filter((page) => page !== '/xieshu/orchestration/'));
  await mount('@xieshu-v2/orchestration-board');

  await fibers.get('@xieshu-v2/repo-governance').dispose();
  await assertNavigation(origin, available.filter((page) => page !== '/xieshu/repo-governance/'));
  await mount('@xieshu-v2/repo-governance');

  for (const [bundle] of optionalPages.toReversed()) {
    await fibers.get(bundle).dispose();
    available.pop();
    await assertNavigation(origin, available);
  }
});
