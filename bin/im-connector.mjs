#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createCommunicationClient } from '../src/adapters/channels/client.mjs';
import { createImConnectorServer } from '../src/adapters/channels/connector.mjs';
import { createHttpProvider } from '../src/adapters/channels/provider.mjs';
import { openChannelStore } from '../src/adapters/channels/store.mjs';

async function main() {
  const {values} = parseArgs({options: {
    config: {type: 'string'}, port: {type: 'string'}, host: {type: 'string'}, help: {type: 'boolean'},
  }});
  if (values.help) {
    console.log('node bin/im-connector.mjs --config <path> [--port <port>] [--host 127.0.0.1]');
    return;
  }
  if (!values.config) throw new Error('--config is required');
  if (values.port !== undefined && (!/^\d{1,5}$/.test(values.port) || Number(values.port) > 65_535)) {
    throw new Error('Invalid connector port');
  }

  process.umask(0o077);
  const directory = dirname(resolve(values.config));
  const config = JSON.parse(readFileSync(values.config, 'utf8'));
  if (Boolean(config.sourceToken) === Boolean(config.sourceTokenFile)) {
    throw new Error('Configure exactly one of sourceToken and sourceTokenFile');
  }
  const token = config.sourceToken ?? readFileSync(resolve(directory, config.sourceTokenFile), 'utf8').trim();
  const client = createCommunicationClient({api: config.api, token, sourcePrincipal: config.sourcePrincipal});
  const provider = config.provider && createHttpProvider(config.provider);
  const store = openChannelStore(resolve(directory, config.stateDirectory ?? '.', 'channel-connector.sqlite'));
  let connector;
  try {
    connector = createImConnectorServer({config, store, client, provider, onError(error, {component}) {
      console.error('IM connector ' + component + ': ' + (error.code ?? error.message));
    }});
    const ended = new Promise(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    const {url} = await connector.start({host: values.host, port: values.port === undefined ? undefined : Number(values.port)});
    console.log(JSON.stringify({service: 'xieshu-im-connector', url}));
    await ended;
  } finally {
    try { await connector?.stop(); }
    finally { store.close(); }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
