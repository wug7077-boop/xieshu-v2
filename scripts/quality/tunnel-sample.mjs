// Keep the fixed pilot intact. Add new test bindings only after checking their Git blobs.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkout, trackedFiles } from './checkout.mjs';
import { validateCatalog } from './catalog.mjs';
import { packedCase, packedFile } from './tunnel-packed.mjs';
import { registerOpcuaProtection } from './tunnel-protection.mjs';

const catalog = JSON.parse(readFileSync(new URL('pilots/tunnel.json', import.meta.url)));
const provider = 'dsh-tunnel-data-sources';
const driver = 'dsh-tunnel-device-driver-opcua';
const runtimeTest = 'test/device-runtime-opcua.test.js';
const kepwareTest = 'test/device-runtime-kepware.test.js';
// The driver is a subpath of the tunnel package. It has no independent version.
const {values} = parseArgs({options: {root: {type: 'string'}}});
let packageVersion = '0.4.0';
let files;
if (values.root !== undefined) {
  const root = realpathSync(values.root);
  const {repository, headSha} = checkout(root);
  if (repository !== catalog.repository) throw new Error('隧道样例与目标仓库不匹配');
  catalog.sourceSha = headSha;
  const paths = new Set(['src', 'package.json', 'cordis.patch.yml', 'test', packedFile, 'e2e/specs/16-device-runtime.spec.mjs']);
  files = new Map(trackedFiles(root, headSha, paths).map(row => [row.path, row.blob]));
  if (!files.has('package.json')) throw new Error('隧道包清单路径缺失');
  const pkg = JSON.parse(execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', files.get('package.json')], {
    cwd: root, encoding: 'utf8', env: {PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1'},
  }));
  if (pkg.name !== 'dsh-tunnel-view' || typeof pkg.version !== 'string') throw new Error('隧道包身份或版本错误');
  packageVersion = pkg.version;
}
// Select one layout for the entire commit so partial moves cannot silently mix both.
const split = files?.has('src/contracts/data-sources-contract.ts');
const source = (folder, file) => split ? 'src/' + folder + '/' + file : 'src/' + file;
const dataContract = source('contracts', 'data-sources-contract.ts');
catalog.title = 'DSH Tunnel View';
catalog.version = packageVersion;
catalog.adapter = 'node';
catalog.quality = {templates: ['node', 'plugin', 'driver'], framework: 'node:test', runtime: 'Node.js 24'};
Object.assign(catalog.components.find(row => row.id === 'environment'), {
  type: 'plugin', architectureLayer: 'L3', attributes: {包版本: packageVersion, plugin: 'dsh-tunnel-view/environment'},
  responsibility: '管理环境预设的原始快照、修订和保存前的引用校验。',
  paths: ['scene-environment-plugin.ts', 'environment-store.ts', 'environment-preset-admin.ts']
    .map(file => source('plugins/environment', file)),
});
catalog.components.push({
  id: provider, title: '数据源插件', type: 'plugin', architectureLayer: 'L3',
  attributes: {包版本: packageVersion, plugin: 'dsh-tunnel-view/data-sources'},
  responsibility: '注册设备驱动，管理数据源台账、会话和采集结果。',
  paths: [source('plugins/data-sources', 'data-sources-plugin.ts'), 'src/data-sources'],
}, {
  id: driver, title: 'OPC UA 驱动插件', type: 'driver', architectureLayer: 'L3',
  attributes: {包版本: packageVersion, plugin: 'dsh-tunnel-view/device-driver-opcua'},
  responsibility: '向数据源服务注册 OPC UA 驱动，管理采样、仿真控制及回执。',
  paths: [source('plugins/device-driver-opcua', 'device-driver-opcua-plugin.ts'), 'src/device-opcua',
    source('domain/opcua', 'opcua-simulation.ts')],
});
catalog.behaviors.find(row => row.id === 'preset.persist').interfaces.push('tunnelSceneEnvironment');
catalog.contracts = [
  {id: 'tunnelDataSources', title: '数据源服务', providerId: provider, consumers: [{componentId: driver}], paths: [dataContract]},
  {id: 'tunnelDeviceDrivers', providerId: provider, consumers: [], paths: [dataContract]},
  {id: 'tunnelSceneEnvironment', providerId: 'environment', consumers: [], paths: [source('contracts', 'scene-environment-contract.ts')]},
  {id: 'webServer', sharedKey: 'dsh/webServer', external: true, consumers: [
    {componentId: provider}, {componentId: driver}, {componentId: 'environment', optional: true},
  ]},
];
// Only list members within this sample. The OPC UA driver is explicitly installed by the test.
catalog.assemblies = [
  {id: 'default', host: 'DSH', profile: '默认装配', componentIds: [provider], paths: ['cordis.patch.yml']},
  {id: 'opcua-packed', host: 'DSH', profile: 'OPC UA 实包测试', componentIds: [provider, driver],
    paths: ['e2e/specs/16-device-runtime.spec.mjs']},
  {id: 'opcua-kepware', host: 'Cordis', profile: 'Kepware 本地连接测试', componentIds: [provider, driver],
    paths: ['test/helpers/device-runtime-fixture.js', kepwareTest]},
  {id: 'opcua-fixture', host: 'Cordis', profile: 'OPC UA 仿真测试', componentIds: [provider, driver],
    paths: ['test/helpers/device-runtime-fixture.js', runtimeTest]},
  {id: 'environment-fixture', host: 'Cordis', profile: '环境预设测试', componentIds: ['environment'],
    paths: ['test/environment-editor.test.js']},
];
function scenario(id, title, variant, expect, componentIds = [provider, driver], interfaces = ['tunnelDataSources']) {
  catalog.behaviors.push({id, title, version: 1, feature: '设备数据采集', variant, expect, componentIds, interfaces});
}
scenario('opcua.simulation', '正常数据采集', 'normal', '仿真源默认只读，开启控制后按命令关联回执。');
scenario('opcua.connection', '连接异常', 'error', '服务端证书不匹配或鉴权失败时连接检查返回 502，错误信息不泄露凭据。');
scenario('opcua.reconnect', '断线恢复', 'recovery', '连接中断后读数清空，重连后恢复采集并记录一次重连。');
// Keep these review targets visible without inferring coverage from a current-version success path.
scenario('opcua.compatibility', '接口兼容性', 'boundary', '待确认数据源接口升级后旧版驱动仍应支持的调用和回执。');
scenario('opcua.missing-service', '依赖缺失', 'error', '待确认缺少宿主或数据源服务时的加载、提示及恢复预期。',
  [driver], ['webServer', 'tunnelDataSources']);
scenario('opcua.reinstall', '插件卸载与重新加载', 'recovery', '卸载驱动后停采，重装后仿真源重新上线。');
catalog.cases.push({
  id: 'opcua.simulation-lifecycle', behaviorIds: ['opcua.simulation', 'opcua.reinstall'], level: 'L1', file: runtimeTest,
  name: 'OPC UA 仿真源通过统一台账管理，默认只读，启停隔离并关联执行回执',
});
catalog.cases.push({
  id: 'opcua.kepware-connection', behaviorIds: ['opcua.connection', 'opcua.reconnect'], level: 'L1', file: kepwareTest,
  name: 'Kepware 接口在本地加密 UA 服务上校验证书、鉴权、浏览、映射、采集及只读保护',
});
if (files) {
  registerOpcuaProtection(catalog,files);
  const packed = packedCase(files.get(packedFile));
  if (packed) {
    catalog.cases.push(packed);
    catalog.assemblies.push({id:'environment-packed',host:'DSH',profile:'环境预设实包测试',
      componentIds:['environment'],paths:[packedFile]});
  }
  const entries = [...catalog.components, ...catalog.contracts, ...catalog.assemblies];
  const paths = [...files.keys()];
  for (const path of entries.flatMap(row => row.paths ?? [])) {
    if (!files.has(path) && !paths.some(file => file.startsWith(path + '/'))) {
      throw new Error('隧道样例路径与目标提交不匹配 ' + path);
    }
  }
}
validateCatalog(catalog, {importOnly:true});
console.log(JSON.stringify(catalog, null, 2));
