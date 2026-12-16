import { realpathSync } from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';

export async function observeFile(root, file, cases, {wholeFiles = false} = {}) {
  const absolute = path.join(root, file);
  const results = new Map(cases.map(item => [item.name, []]));
  let success = false, skipped = false, enumerated = 0;
  const target = realpathSync(absolute);
  if (target !== absolute) throw new Error('Symlinked pilot test: ' + file);
  // The runner applies this budget to the entire file, including setup.
  const timeout = Math.min(360_000, 60_000 + Math.max(0,cases.length - 1) * 10_000);
  const stream = run({
    cwd: root, files: [absolute], timeout, execArgv: [],
    testNamePatterns: wholeFiles ? undefined : cases.map(item => new RegExp('^' + RegExp.escape(item.name) + '$')),
  });
  // Node reports ordered child outcomes before their top-level parent. A parent can
  // pass even when a child was skipped or marked TODO.
  const incomplete = [], members = [], nested = [];
  function record(data,name,status,children) {
    enumerated++;
    if (data.file !== absolute || data.details.type !== 'test' || !results.has(name)) return;
    results.get(name).push({
      status: children.length && status === 'pass' ? 'incomplete' : status,
      line: data.line, durationMs: data.details.duration_ms, ...(children.length ? {children} : {}),
    });
  }
  for await (const {type, data} of stream) {
    if (type === 'test:summary' && !data.file) success = data.success;
    if (!['test:pass', 'test:fail'].includes(type)) continue;
    const status = data.skip !== undefined ? 'skip' : data.todo !== undefined ? 'todo'
      : type === 'test:pass' ? 'pass' : 'fail';
    // An unregistered skip or TODO leaves a gap even if the runner exits cleanly.
    if (status === 'skip' || status === 'todo') skipped = true;
    if (data.nesting > 0) {
      if (status !== 'pass') {
        incomplete.push({name:data.name,status});
        if (data.nesting > 1) nested.push({name:data.name,status});
      }
      if (data.nesting === 1) members.push({data,status,children:nested.splice(0)});
      continue;
    }
    // A describe suite emits its direct tests before the suite receipt.
    // Never promote t.test subtests to independent cases.
    if (data.details.type === 'suite' && data.file === absolute) {
      for (const member of members) {
        record(member.data,data.name+' '+member.data.name,
          member.status,member.children);
      }
    } else record(data,data.name,status,incomplete.splice(0));
    incomplete.length = members.length = nested.length = 0;
  }
  return {
    file, success,
    ...(wholeFiles && !skipped ? {wholeFile: true, enumerated} : {}),
    ...(wholeFiles ? {discovered: cases.filter(item => results.get(item.name).length === 1).map(item => item.id)} : {}),
    results: cases.map(({id, name}) => {
      const matches = results.get(name);
      if (matches.length === 1) return {id, ...matches[0]};
      return {id, status: matches.length ? 'ambiguous' : 'unobserved'};
    }),
  };
}
