import { createDaemonEventProxy, createDaemonProxy } from '@xieshu-v2/daemon-client';

const scopes = ['global', 'project', 'container'];
const routes = [
  ['GET', 'service'],
  ...scopes.flatMap(scope => [['GET', 'config/' + scope], ['POST', 'config/' + scope]]),
];

export function containerConfigController(config) {
  const lifecycle = new AbortController();
  const options = { ...config, signal: lifecycle.signal };
  return {
    proxy: createDaemonProxy({ ...options, routes, label: '容器配置' }),
    stream: createDaemonEventProxy(options),
    dispose: () => lifecycle.abort(),
  };
}
