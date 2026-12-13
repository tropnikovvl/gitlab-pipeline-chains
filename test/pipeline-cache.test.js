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

test('load after dump gives the same get() answers', () => {
  const a = createPipelineCache({ now: () => 0 });
  a.set('g/a#1', { updatedAt: 't1', raw: { iid: '1' } });
  a.set('g/b#2', { updatedAt: 't2', raw: { iid: '2' } });
  const b = createPipelineCache({ now: () => 0 });
  b.load(a.dump());
  assert.deepEqual(b.get('g/a#1'), { updatedAt: 't1', raw: { iid: '1' } });
  assert.deepEqual(b.get('g/b#2'), { updatedAt: 't2', raw: { iid: '2' } });
});

test('a loaded entry counts as used at load time, so sweep keeps it for idleMs', () => {
  let t = 5000;
  const cache = createPipelineCache({ now: () => t, idleMs: 1000 });
  cache.load([['a', { updatedAt: 't', raw: {} }]]);
  t = 5900;
  cache.sweep();
  assert.ok(cache.get('a'));
});
