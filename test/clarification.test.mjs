import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateClarificationScope } from '../src/domain/guard-floor.mjs';
import { commitTopicFile } from '../src/control/clarification-files.mjs';

test('主题提交入口在 Git I/O 前拒绝跨主题、目录穿越与非主题路径', () => {
  assert.equal(evaluateClarificationScope('one', ['.scratch/one/spec.md', '.scratch/one/notes/a']).status, 'allowed');
  for (const file of ['README.md', '.scratch/one', '.scratch/one-more/spec.md', '.scratch/one/../two/spec.md']) {
    assert.throws(() => commitTopicFile('/missing', 'one', file, 'save'), {status: 422, code: 'guard-floor-violation'});
  }
});
