#!/usr/bin/env node
/**
 * Unified delivery query & decision CLI forwarded directly to xieshu-daemon (zero Temporal).
 * Replaces Temporal executeUpdate + approval.json side-files with /api/runs & /api/waits/:id/resolve.
 */
import { daemonRequest } from '../src/control/orchestrator/cli.mjs';

function usage() {
  throw new Error('用法：npm run delivery -- get <runId> | approve <waitId> <JSON> | accept-review-risk <waitId> <JSON>（推荐使用 xieshu run show|resolve）');
}

function parseJson(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(`${label} must be valid JSON`); }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === 'get' && args.length === 1) {
    const [runId] = args;
    return daemonRequest(`/api/runs/${encodeURIComponent(runId)}`);
  }
  if ((command === 'approve' || command === 'accept-review-risk') && args.length >= 2) {
    const [waitId, json] = args;
    const payload = parseJson(json, command === 'approve' ? 'Approval' : 'ReviewRiskAcceptance');
    return daemonRequest(`/api/waits/${encodeURIComponent(waitId)}/resolve`, {
      method: 'POST',
      body: {
        action: command === 'approve' ? (payload.action ?? 'approve') : (payload.action ?? 'accept'),
        ...payload,
      },
    });
  }
  usage();
}

main(process.argv.slice(2)).then(result => {
  if (result !== undefined) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}).catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
