import { createRequire } from 'node:module';
import path from 'node:path';
import { isIssueReviewModelId } from '../domain/issue-review.mjs';
import { command, sourceRepo } from './native-orca.mjs';

const require = createRequire(import.meta.url);
const bundledClient = '/opt/Orca/resources/app.asar.unpacked/out/cli/runtime/client.js';

export async function readOrcaAgentModels(repository, agent = 'claude', { env = process.env, run = command } = {}) {
  const unavailable = { source: 'unavailable', models: [] };
  const filename = env.XIESHU_ORCA_RUNTIME_CLIENT ?? (process.platform === 'linux' ? bundledClient : '');
  if (!path.isAbsolute(filename)) return unavailable;

  try {
    const { RuntimeClient } = require(filename);
    const source = await sourceRepo(repository, (exe, args, cwd) => run(exe, args, cwd, { timeout: 2500 }));
    const client = new RuntimeClient(undefined, 7000);
    const { result } = await client.call('agentSession.modelCatalog', {
      agent,
      worktree: 'path:' + source.path,
      waitForListing: true,
    }, { timeoutMs: 7000 });
    if (!['probe', 'live-session'].includes(result?.origin) || !Array.isArray(result.models)) return unavailable;

    const choices = new Map();
    for (const row of result.models) {
      if (!isIssueReviewModelId(row?.id) || choices.has(row.id)) continue;
      const label = typeof row.label === 'string' ? row.label.trim().slice(0, 180) : '';
      choices.set(row.id, { id: row.id, label: label || row.id });
    }
    return choices.size ? { source: 'orca', models: [...choices.values()] } : unavailable;
  } catch {
    return unavailable;
  }
}

export async function readOrcaClaudeModels(repository, options) {
  return readOrcaAgentModels(repository, 'claude', options);
}
