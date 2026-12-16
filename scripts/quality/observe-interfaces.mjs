import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { normalizeObservation } from '@xieshu-v2/quality-center/interfaces';

// Consumer dependencies, not a claim that Orca itself requires all of these options.
export const commands = [
  ['agent models', ['orcaWt', 'agImpl'], ['--agent', '--worktree']],
  ['terminal show', ['orcaWt', 'wakegw', 'orcaRun'], ['--terminal']],
  ['orchestration run-create', ['orcaRun'], ['--from', '--objective', '--full']],
  ['orchestration request-show', ['orcaRun', 'orcaMail'], ['--request', '--full']],
  ['orchestration inbox', ['orcaMail', 'bus4330'], ['--terminal', '--limit', '--full']],
  ['orchestration send', ['orcaMail', 'wakegw', 'orcaWt'],
    ['--type', '--type=handoff', '--from', '--to', '--subject', '--body', '--full']],
];
const cli = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev'
  : process.platform === 'linux' ? 'orca-ide' : 'orca');

function read(args) {
  const result = spawnSync(cli, args, {encoding: 'utf8', timeout: 6000, maxBuffer: 512 * 1024});
  return result.status === 0 ? result.stdout.trim() : '';
}

if (import.meta.main) {
  const reported = read(['--version']);
  const version = /^\d+\.\d+\.\d+(?:[-+.][\w.-]+)?$/.test(reported) ? reported : null;
  const repository = 'wug7077-boop/xieshu-v2';
  const interfaces = commands.map(([command, componentIds, dependencies]) => {
    const id = 'orca ' + command;
    const metadata = {id, componentIds, dependency: 'Orca CLI', version,
      required: [...dependencies, '--environment', '--json']};
    const lines = version ? read([...command.split(' '), '--help']).split(/\r?\n/) : [];
    const prefix = 'Usage: ' + id;
    // Outside an Orca session the installed launcher prints its executable
    // name. Keep the logical interface ID stable across both environments.
    const header = lines.map(line=>line.replace(/^Usage: orca-(?:ide|dev) /,'Usage: orca '))
      .find(line => line === prefix || line.startsWith(prefix + ' '));
    const start = lines.findIndex(line => line.trim() === 'Options:') + 1;
    const end = lines.findIndex((line, i) => i >= start && !line.trim());
    const options = lines.slice(start, end < 0 ? undefined : end).filter(line => /^\s+--[\w-]+\b/.test(line)).map(line =>
      line.trim().replace(/\s+/g, ' ').replace(/(^|\s)(?:~?\/|[A-Za-z]:\\)\S+/g, '$1<path>')).sort();
    if (!header || !start || !options.length) {
      return {...metadata, available: false, flags: [], usage: '', helpDigest: null};
    }

    // Record only the option synopsis and a fingerprint, never prose, paths or error output.
    const terms = header.slice(prefix.length).replace(/\s+/g, ' ')
      .match(/\[(?:[\w <>|:.-]|\[[\w <>|:.-]+\])+\]|--[\w-]+(?: <[\w:|.-]+>)?/g) ?? [];
    const usage = [prefix, ...terms].join(' ');
    const flags = new Set(options.map(line => line.split(' ')[0]));
    if (options.some(line => /^--type\b.*\bhandoff\b/.test(line))) flags.add('--type=handoff');
    const helpDigest = createHash('sha256').update(JSON.stringify([terms.sort(), options])).digest('hex');
    return {...metadata, available: true, flags: [...flags], usage, helpDigest};
  });
  const snapshot = normalizeObservation({schemaVersion: 1, repository, observedAt: new Date().toISOString(), interfaces},
    repository);
  console.log(JSON.stringify(snapshot, null, 2));
  if (interfaces.some(item => !item.available)) process.exitCode = 1;
}
