// TEMPORAL_CLI=/path/to/temporal node test/integration/slice-pr-delivery.mjs <new-evidence-directory> <split|combined|split-repair> [--fail-ci]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const [output, mode, ...extra] = process.argv.slice(2);
const failCi = extra.length === 1 && extra[0] === '--fail-ci' && ['combined', 'split-repair'].includes(mode);
assert.ok(output && ['split', 'combined', 'split-repair'].includes(mode) && (extra.length === 0 || failCi),
  'Expected a new evidence directory, a slice mode and optionally --fail-ci for combined or split-repair');
const root = path.resolve(output);
await mkdir(root);
process.argv.splice(2, Infinity, path.join(root, 'collection'), root, mode, ...extra);
await import('./slice-collection.mjs');
