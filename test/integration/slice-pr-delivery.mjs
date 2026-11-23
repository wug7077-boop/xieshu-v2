// TEMPORAL_CLI=/path/to/temporal node test/integration/slice-pr-delivery.mjs <new-evidence-directory> <split|combined>
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const [output, mode, ...extra] = process.argv.slice(2);
assert.ok(output && ['split', 'combined', 'split-repair'].includes(mode) && extra.length === 0,
  'Expected a new evidence directory followed by split, combined or split-repair');
const root = path.resolve(output);
await mkdir(root);
process.argv.splice(2, Infinity, path.join(root, 'collection'), root, mode);
await import('./slice-collection.mjs');
