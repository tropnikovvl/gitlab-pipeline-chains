import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findLatestPipeline } from '../src/latest-pipeline.js';

function fakeClient({ rest = () => [], restPage = () => ({ data: [], nextPage: null }) } = {}) {
  const calls = { rest: [], restPage: [] };
  return {
    calls,
    async rest(path, query) { calls.rest.push({ path, query }); return rest(path, query); },
    async restPage(path, query) { calls.restPage.push({ path, query }); return restPage(path, query); },
  };
}

const tagWatch = { id: 'x', project: 'g/r', ref: { type: 'latest-tag' } };

test('branch watch returns latest pipeline ref', async () => {
  const c = fakeClient({ rest: () => [{ id: 900, iid: 42, ref: 'main' }] });
  const r = await findLatestPipeline(c, { id: 'a', project: 'g/r', ref: { type: 'branch', name: 'main' } });
  assert.deepEqual(r, { project: 'g/r', iid: '42' });
  assert.equal(c.calls.rest[0].path, '/projects/g%2Fr/pipelines');
  assert.deepEqual(c.calls.rest[0].query, { ref: 'main', order_by: 'id', sort: 'desc', per_page: 1 });
});

test('branch with no pipelines returns null', async () => {
  const c = fakeClient({ rest: () => [] });
  const r = await findLatestPipeline(c, { id: 'a', project: 'g/r', ref: { type: 'branch', name: 'dev' } });
  assert.equal(r, null);
});

const pushEvent = (refType, ref, action) => ({ action_name: 'pushed', push_data: { ref_type: refType, ref, action } });
const eventsClient = (pages, { tags = [], pipelines = (q) => [{ iid: q.ref === 'v2' ? 22 : 11 }] } = {}) => fakeClient({
  restPage: (path, q) => pages[q.page] ?? { data: [], nextPage: null },
  rest: (path, q) => (path.endsWith('/repository/tags') ? tags : pipelines(q)),
});

test('latest tag is the newest tag creation in push events', async () => {
  const c = eventsClient({ 1: { data: [
    pushEvent('branch', 'main', 'pushed'),
    pushEvent('tag', 'v2', 'created'),
    pushEvent('tag', 'v1', 'created'),
  ], nextPage: null } });
  assert.deepEqual(await findLatestPipeline(c, tagWatch), { project: 'g/r', iid: '22' });
  assert.equal(c.calls.restPage[0].path, '/projects/g%2Fr/events');
  assert.deepEqual(c.calls.restPage[0].query, { action: 'pushed', per_page: 100, page: 1 });
  assert.deepEqual(c.calls.rest[0].query, { ref: 'v2', scope: 'tags', order_by: 'id', sort: 'desc', per_page: 1 });
});

test('a rerun of an old tag does not make it the latest', async () => {
  // Pipelines do not matter: only tag creation events decide.
  const c = eventsClient({ 1: { data: [pushEvent('tag', 'v2', 'created'), pushEvent('tag', 'v1', 'created')], nextPage: null } },
    { pipelines: (q) => [{ iid: q.ref === 'v2' ? 22 : 99 }] });
  assert.deepEqual(await findLatestPipeline(c, tagWatch), { project: 'g/r', iid: '22' });
});

test('a removed tag is skipped', async () => {
  const c = eventsClient({ 1: { data: [
    pushEvent('tag', 'v2', 'removed'),
    pushEvent('tag', 'v2', 'created'),
    pushEvent('tag', 'v1', 'created'),
  ], nextPage: null } });
  assert.deepEqual(await findLatestPipeline(c, tagWatch), { project: 'g/r', iid: '11' });
});

test('events are paged until a tag creation is found', async () => {
  const c = eventsClient({
    1: { data: [pushEvent('branch', 'main', 'pushed')], nextPage: 2 },
    2: { data: [pushEvent('tag', 'v2', 'created')], nextPage: null },
  });
  assert.deepEqual(await findLatestPipeline(c, tagWatch), { project: 'g/r', iid: '22' });
  assert.equal(c.calls.restPage.length, 2);
});

test('without tag events, the tag with the newest commit is used', async () => {
  const c = eventsClient({}, { tags: [{ name: 'v2' }] });
  assert.deepEqual(await findLatestPipeline(c, tagWatch), { project: 'g/r', iid: '22' });
  const tagsCall = c.calls.rest.find((x) => x.path.endsWith('/repository/tags'));
  assert.deepEqual(tagsCall.query, { order_by: 'updated', sort: 'desc', per_page: 1 });
});

test('project with no tags returns null', async () => {
  assert.equal(await findLatestPipeline(eventsClient({}), tagWatch), null);
});

test('tag watch returns the latest pipeline of that tag', async () => {
  const c = fakeClient({ rest: () => [{ iid: 9 }] });
  const r = await findLatestPipeline(c, { id: 't', project: 'g/r', ref: { type: 'tag', name: 'v1.0.0' } });
  assert.deepEqual(r, { project: 'g/r', iid: '9' });
  assert.deepEqual(c.calls.rest[0].query, { ref: 'v1.0.0', scope: 'tags', order_by: 'id', sort: 'desc', per_page: 1 });
});
