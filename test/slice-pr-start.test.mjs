import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSlicePrStart } from '../src/control/run-slice-pr-delivery.mjs';

test('a V1 slice release gets the retirement diagnostic when resumed', () => {
  const workflowId = 'slice-pr-fixture';
  const taskQueue = 'xieshu-v2-slice-pr/' + workflowId;
  const type = {workflowType: {name: 'slicePrDelivery'}, taskQueue: {name: taskQueue}};
  const attrs = original => ({...type, input: {payloads: [{data: Buffer.from(JSON.stringify(original))}]}});
  const legacy = {workflowId, mode: 'combined', deliveries: [{id: 'combined', input: {workflowId: workflowId + '-combined'}}]};
  const current = {...legacy, deliveries: [{id: 'combined', input: {...legacy.deliveries[0].input, engineVersion: 'v2'}}]};
  assert.throws(() => assertSlicePrStart(attrs(legacy), taskQueue, current), /旧 V1（autoSinglePr）切片发布 Run 已停止接回/);
  assert.doesNotThrow(() => assertSlicePrStart(attrs(current), taskQueue, current));
  assert.throws(() => assertSlicePrStart(attrs({...current, mode: 'split'}), taskQueue, current), /模式、候选、配置或工作树绑定不同/);
});
