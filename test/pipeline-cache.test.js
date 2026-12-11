import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPipelineCache } from '../src/pipeline-cache.js';

test('the cache keeps a pipeline by key with its updatedAt', () => {
  const cache = createPipelineCache({ now: () => 0 });
  assert.equal(cache.get('g/a#1'), undefined);
  cache.set('g/a#1', { updatedAt: 't1', raw: { iid: '1' } });
  assert.deepEqual(cache.get('g/a#1'), { updatedAt: 't1', raw: { iid: '1' } });
});

test('sweep removes entries not used for idleMs', () => {
  let t = 0;
  const cache = createPipelineCache({ now: () => t, idleMs: 1000 });
  cache.set('a', { updatedAt: 't', raw: {} });
  cache.set('b', { updatedAt: 't', raw: {} });
  t = 900;
  cache.get('a');
  t = 1000;
  cache.sweep();
  assert.ok(cache.get('a'));
  assert.equal(cache.get('b'), undefined);
});
