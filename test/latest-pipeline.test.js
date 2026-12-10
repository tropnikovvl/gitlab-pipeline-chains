import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findLatestPipeline, createTagCache, mergeTagDates, pickLatestTag,
} from '../src/latest-pipeline.js';

function fakeClient({ rest = () => [], restPage = () => ({ data: [], nextPage: null }) } = {}) {
  const calls = { rest: [], restPage: [] };
  return {
    calls,
    async rest(path, query) { calls.rest.push({ path, query }); return rest(path, query); },
    async restPage(path, query) { calls.restPage.push({ path, query }); return restPage(path, query); },
  };
}

const tagWatch = { id: 'x', project: 'g/r', ref: { type: 'latest-tag' } };

test('pickLatestTag uses earliest pipeline date per tag', () => {
  const m = new Map();
  mergeTagDates(m, [
    { ref: 'v1.0', created_at: '2026-12-10T10:00:00Z' },
    { ref: 'v2.0', created_at: '2026-12-05T10:00:00Z' },
    { ref: 'v1.0', created_at: '2026-01-01T10:00:00Z' },
  ]);
  assert.equal(pickLatestTag(m), 'v2.0');
  assert.equal(m.get('v1.0'), '2026-01-01T10:00:00Z');
});

test('pickLatestTag empty -> null', () => {
  assert.equal(pickLatestTag(new Map()), null);
});

test('branch watch returns latest pipeline ref', async () => {
  const c = fakeClient({ rest: () => [{ id: 900, iid: 42, ref: 'main' }] });
  const r = await findLatestPipeline(c, { id: 'a', project: 'g/r', ref: { type: 'branch', name: 'main' } }, createTagCache());
  assert.deepEqual(r, { project: 'g/r', iid: '42' });
  assert.equal(c.calls.rest[0].path, '/projects/g%2Fr/pipelines');
  assert.deepEqual(c.calls.rest[0].query, { ref: 'main', order_by: 'id', sort: 'desc', per_page: 1 });
});

test('branch with no pipelines returns null', async () => {
  const c = fakeClient({ rest: () => [] });
  const r = await findLatestPipeline(c, { id: 'a', project: 'g/r', ref: { type: 'branch', name: 'dev' } }, createTagCache());
  assert.equal(r, null);
});

test('latest-tag pages through all pages on first call, then only page 1', async () => {
  const pages = {
    1: { data: [{ ref: 'v3', created_at: '2026-12-09T00:00:00Z' }], nextPage: 2 },
    2: { data: [{ ref: 'v2', created_at: '2026-12-01T00:00:00Z' }], nextPage: null },
  };
  const c = fakeClient({
    restPage: (_, q) => pages[q.page],
    rest: (_, q) => [{ iid: q.ref === 'v3' ? 77 : 66, ref: q.ref }],
  });
  const cache = createTagCache();
  assert.deepEqual(await findLatestPipeline(c, tagWatch, cache), { project: 'g/r', iid: '77' });
  assert.equal(c.calls.restPage.length, 2);
  assert.deepEqual(c.calls.restPage[0].query, { scope: 'tags', order_by: 'id', sort: 'desc', per_page: 100, page: 1 });
  assert.deepEqual(c.calls.rest[0].query, { ref: 'v3', scope: 'tags', order_by: 'id', sort: 'desc', per_page: 1 });

  await findLatestPipeline(c, tagWatch, cache);
  assert.equal(c.calls.restPage.length, 3);
  assert.equal(c.calls.restPage[2].query.page, 1);
});

test('old tag rerun on page 1 does not win once its first pipeline is cached', async () => {
  let call = 0;
  const c = fakeClient({
    restPage: () => {
      call += 1;
      if (call === 1) return { data: [{ ref: 'v2', created_at: '2026-12-05T00:00:00Z' }], nextPage: 2 };
      if (call === 2) return { data: [{ ref: 'v1', created_at: '2026-01-01T00:00:00Z' }], nextPage: null };
      return { data: [{ ref: 'v1', created_at: '2026-12-10T00:00:00Z' }], nextPage: 2 };
    },
    rest: (_, q) => [{ iid: q.ref === 'v2' ? 2 : 1 }],
  });
  const cache = createTagCache();
  await findLatestPipeline(c, tagWatch, cache);
  assert.deepEqual(await findLatestPipeline(c, tagWatch, cache), { project: 'g/r', iid: '2' });
});

test('latest-tag stops at 50 pages', async () => {
  const c = fakeClient({
    restPage: (_, q) => ({ data: [{ ref: `t${q.page}`, created_at: '2026-01-01T00:00:00Z' }], nextPage: q.page + 1 }),
    rest: () => [{ iid: 1 }],
  });
  await findLatestPipeline(c, tagWatch, createTagCache());
  assert.equal(c.calls.restPage.length, 50);
});

test('project with no tags returns null', async () => {
  const c = fakeClient();
  assert.equal(await findLatestPipeline(c, tagWatch, createTagCache()), null);
});
