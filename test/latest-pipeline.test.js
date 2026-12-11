import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestTagName, createTagNames } from '../src/latest-pipeline.js';

function fakeClient({ rest = () => [], restPage = () => ({ data: [], nextPage: null }) } = {}) {
  const calls = { rest: [], restPage: [] };
  return {
    calls,
    async rest(path, query) { calls.rest.push({ path, query }); return rest(path, query); },
    async restPage(path, query) { calls.restPage.push({ path, query }); return restPage(path, query); },
  };
}

const pushEvent = (refType, ref, action) => ({ action_name: 'pushed', push_data: { ref_type: refType, ref, action } });
const eventsClient = (pages, { tags = [] } = {}) => fakeClient({
  restPage: (path, q) => pages[q.page] ?? { data: [], nextPage: null },
  rest: () => tags,
});

test('latest tag is the newest tag creation in push events', async () => {
  const c = eventsClient({ 1: { data: [
    pushEvent('branch', 'main', 'pushed'),
    pushEvent('tag', 'v2', 'created'),
    pushEvent('tag', 'v1', 'created'),
  ], nextPage: null } });
  assert.equal(await latestTagName(c, 'g/r'), 'v2');
  assert.equal(c.calls.restPage[0].path, '/projects/g%2Fr/events');
  assert.deepEqual(c.calls.restPage[0].query, { action: 'pushed', per_page: 100, page: 1 });
  assert.equal(c.calls.rest.length, 0);
});

test('a removed tag is skipped', async () => {
  const c = eventsClient({ 1: { data: [
    pushEvent('tag', 'v2', 'removed'),
    pushEvent('tag', 'v2', 'created'),
    pushEvent('tag', 'v1', 'created'),
  ], nextPage: null } });
  assert.equal(await latestTagName(c, 'g/r'), 'v1');
});

test('events are paged until a tag creation is found', async () => {
  const c = eventsClient({
    1: { data: [pushEvent('branch', 'main', 'pushed')], nextPage: 2 },
    2: { data: [pushEvent('tag', 'v2', 'created')], nextPage: null },
  });
  assert.equal(await latestTagName(c, 'g/r'), 'v2');
  assert.equal(c.calls.restPage.length, 2);
});

test('without tag events, the tag with the newest commit is used', async () => {
  const c = eventsClient({}, { tags: [{ name: 'v2' }] });
  assert.equal(await latestTagName(c, 'g/r'), 'v2');
  assert.equal(c.calls.rest[0].path, '/projects/g%2Fr/repository/tags');
  assert.deepEqual(c.calls.rest[0].query, { order_by: 'updated', sort: 'desc', per_page: 1 });
});

test('project with no tags returns null', async () => {
  assert.equal(await latestTagName(eventsClient({}), 'g/r'), null);
});

test('the tag name is read once in 5 minutes per project', async () => {
  let t = 0;
  const c = eventsClient({ 1: { data: [pushEvent('tag', 'v2', 'created')], nextPage: null } });
  const names = createTagNames({ client: c, now: () => t });
  assert.equal(await names.get('g/r'), 'v2');
  t = 299_999;
  assert.equal(await names.get('g/r'), 'v2');
  assert.equal(c.calls.restPage.length, 1);
  t = 300_000;
  await names.get('g/r');
  assert.equal(c.calls.restPage.length, 2);
  names.clear();
  await names.get('g/r');
  assert.equal(c.calls.restPage.length, 3);
});
