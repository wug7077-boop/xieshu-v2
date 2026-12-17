import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startWorkbenchHost } from '../scripts/quality/workbench-host.mjs';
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
import qualityProfile from '../profiles/dsh/quality.json' with { type: 'json' };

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
  ['@xieshu-v2/quality-center', '/xieshu/quality/'],
];
const hubPages = ['home','issues','approvals','system'].map(key => '/xieshu/projects/' + key);
const allPages = [...defaultPages, ...optionalPages.map(([, page]) => page), ...hubPages, '/xieshu/config/platform','/xieshu/precommit/'];

async function startHost(t, profile) {
  const host = await startWorkbenchHost(profile);
  t.after(host.dispose);
  return host;
}

async function assertNavigation(origin, available) {
  const hub = available.includes('/xieshu/projects/');
  available = [...available,...(hub ? hubPages : []),...(available.includes('/xieshu/config/') ? ['/xieshu/config/platform'] : [])];
  const parent = hub ? {'/xieshu/observer/':'/xieshu/projects/issues', '/xieshu/gate-diagnostics/':'/xieshu/projects/system'} : {};
  const menuPages = available.filter(page => !parent[page]);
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
    assert.deepEqual(links.map(({ href }) => href).sort(), menuPages.toSorted(), page);
    assert.deepEqual(links.filter(({ current }) => current).map(({ href }) => href), [parent[page] ?? page], page);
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
  [qualityProfile, '/xieshu/quality/'],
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

test('precommit standalone profile serves /xieshu/precommit/ with the gate management menu item', async t => {
  const { origin } = await startHost(t, precommitProfile);
  const res = await fetch(origin + '/xieshu/precommit/');
  assert.equal(res.status, 200);
  const html = await res.text();
  const menu = /<nav\b[^>]*aria-label="工作台导航"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
  assert.ok(menu);
  assert.match(menu[1], /\/xieshu\/precommit\//);
  assert.match(menu[1], />门禁管理</);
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
