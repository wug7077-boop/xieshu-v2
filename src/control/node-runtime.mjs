import { execFileSync } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

// Leave '..' in place for the filesystem to resolve after any preceding symlink.
export function shellPathEntry(directory, name, cwd) {
  const entry = directory ? directory + path.sep + name : name;
  return path.isAbsolute(entry) ? entry : cwd + path.sep + entry;
}

// A separate installation can contain an identical Node binary. Only pay for
// this comparison when size matches; ordinary symlinks and hardlinks use the inode.
function matchesRunningNode(fd, candidate, runtimeFile, runtime) {
  if (candidate.dev === runtime.dev && candidate.ino === runtime.ino) return true;
  if (candidate.size !== runtime.size) return false;
  const known = openSync(runtimeFile, 'r');
  try {
    const left = Buffer.allocUnsafe(256 * 1024);
    const right = Buffer.allocUnsafe(left.length);
    for (let offset = 0; ; ) {
      const length = readSync(fd, left, 0, left.length, offset);
      if (readSync(known, right, 0, right.length, offset) !== length) return false;
      if (!length) return BigInt(offset) === runtime.size && fstatSync(fd, {bigint: true}).ctimeNs === candidate.ctimeNs;
      if (!left.subarray(0, length).equals(right.subarray(0, length))) return false;
      offset += length;
    }
  } finally {
    closeSync(known);
  }
}

export function shebangCommand(fd) {
  const header = Buffer.alloc(256);
  const bytes = header.subarray(0, readSync(fd, header, 0, header.length, 0));
  if (bytes[0] !== 35 || bytes[1] !== 33) return null;
  const newline = bytes.indexOf(10);
  if (newline < 0 && bytes.length === header.length) return null;
  const line = new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, newline < 0 ? bytes.length : newline));
  return line.includes('\0') ? null : line;
}

export function shebangInterpreter(fd) {
  const line = shebangCommand(fd);
  return line && /^#![ \t]*([^ \t\0]+)/.exec(line)?.[1];
}

function nodeFileKind(file, cwd, runtimeFile, runtime) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const candidate = fstatSync(fd, {bigint: true});
    if (!candidate.isFile()) return 'unknown';
    if (matchesRunningNode(fd, candidate, runtimeFile, runtime)) return 'native';
    const interpreter = shebangInterpreter(fd);
    if (!interpreter) return 'unknown';
    try { statSync(path.isAbsolute(interpreter) ? interpreter : shellPathEntry('', interpreter, cwd)); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return 'missing-interpreter'; }
    return 'unknown'; // A runnable script does not necessarily forward its arguments to Node.
  } finally {
    closeSync(fd);
  }
}

function retriesMissingInterpreter(runner) {
  try {
    // env uses execvp to continue the search after ENOENT, as dash does.
    return process.platform === 'linux' && (runner === '/usr/bin/env' || (path.isAbsolute(runner) &&
      realpathSync.native(runner) === realpathSync.native('/bin/dash')));
  } catch { return false; }
}

// A repository shell or an npm shebang can start Node by name. Only attest
// the selected image; never run a candidate executable to identify it.
export function pathSelectsRunningNode(cwd, searchPath, runner = '/bin/sh') {
  searchPath ??= execFileSync('/bin/sh', ['-c', 'printf %s "$PATH"'], {env: {}, encoding: 'utf8', timeout: 1000});
  // procfs names the executable actually running, even after an on-disk upgrade.
  const runtimeFile = process.platform === 'linux' && statSync('/proc/self/exe', {throwIfNoEntry: false})
    ? '/proc/self/exe' : process.execPath;
  const runtime = statSync(runtimeFile, {bigint: true});
  for (const directory of searchPath.split(path.delimiter)) {
    const file = shellPathEntry(directory, 'node', cwd);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
    } catch { continue; }
    try {
      const kind = nodeFileKind(file, cwd, runtimeFile, runtime);
      if (kind === 'native') return true;
      if (kind !== 'missing-interpreter' || !retriesMissingInterpreter(runner)) return false;
    } catch { return false; }
  }
  return false;
}
