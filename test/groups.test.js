import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGroupResolver, expandWatches, memberId, parseMemberId } from '../src/groups.js';
import { GitlabError, GitlabAuthError } from '../src/gitlab-client.js';

function groupClient(pages, calls = { list: 0 }) {
  return {
    calls,
    async rest(path) {
      if (path === '/groups/g%2Fgrp') return { id: 7 };
      throw new Error('unexpected ' + path);
    },
    async restPage(path, q) {
      assert.equal(path, '/groups/7/projects');
      calls.list += 1;
      if (pages instanceof Error) throw pages;
      return typeof pages === 'function' ? pages(q) : pages[q.page];
    },
  };
}

const twoProjects = { 1: { data: [
  { path_with_namespace: 'g/grp/api', default_branch: 'main' },
  { path_with_namespace: 'g/grp/sub/web', default_branch: 'develop' },
  { path_with_namespace: 'g/grp/empty', default_branch: null },
], nextPage: null } };

test('member ids join the group watch id and the project path', () => {
  assert.equal(memberId('ab12', 'g/grp/api'), 'ab12:g/grp/api');
  assert.deepEqual(parseMemberId('ab12:g/grp/api'), { groupId: 'ab12', project: 'g/grp/api' });
  assert.equal(parseMemberId('ab12'), null);
});

test('a group watch expands to one lane per project on its default branch', async () => {
  const resolver = createGroupResolver({ client: groupClient(twoProjects) });
  const { lanes, groups } = await expandWatches([
    { id: 'p1', project: 'g/solo', ref: { type: 'branch', name: 'main' } },
    { id: 'g1', group: 'g/grp' },
  ], resolver);
  assert.deepEqual(lanes.map((l) => [l.id, l.project, l.ref.name]), [
    ['p1', 'g/solo', 'main'],
    ['g1:g/grp/api', 'g/grp/api', 'main'],
    ['g1:g/grp/sub/web', 'g/grp/sub/web', 'develop'],
  ]);
  assert.deepEqual(lanes[1].group, { id: 'g1', path: 'g/grp' });
  assert.deepEqual(groups, [{ id: 'g1', path: 'g/grp', count: 2, error: null, excluded: [] }]);
});

test('overrides, a group ref and excluded projects shape the lanes', async () => {
  const resolver = createGroupResolver({ client: groupClient(twoProjects) });
  const { lanes } = await expandWatches([{
    id: 'g1', group: 'g/grp', ref: { type: 'latest-tag' },
    overrides: { 'g/grp/api': { type: 'tag', name: 'v1' } },
    excluded: ['g/grp/sub/web'],
  }], resolver);
  assert.deepEqual(lanes.map((l) => [l.project, l.ref]), [
    ['g/grp/api', { type: 'tag', name: 'v1' }],
    ['g/grp/empty', { type: 'latest-tag' }],
  ]);
});

test('the project list is cached for the TTL and read again after it', async () => {
  let t = 0;
  const calls = { list: 0 };
  const resolver = createGroupResolver({ client: groupClient(twoProjects, calls), ttlMs: 1000, now: () => t });
  await resolver.projects('g/grp');
  await resolver.projects('g/grp');
  assert.equal(calls.list, 1);
  t = 1000;
  await resolver.projects('g/grp');
  assert.equal(calls.list, 2);
});

test('a new project shows up after the TTL', async () => {
  let t = 0;
  let extra = [];
  const resolver = createGroupResolver({
    client: groupClient(() => ({ data: [{ path_with_namespace: 'g/grp/api', default_branch: 'main' }, ...extra], nextPage: null })),
    ttlMs: 1000, now: () => t,
  });
  assert.equal((await expandWatches([{ id: 'g1', group: 'g/grp' }], resolver)).lanes.length, 1);
  extra = [{ path_with_namespace: 'g/grp/new', default_branch: 'main' }];
  t = 1000;
  assert.equal((await expandWatches([{ id: 'g1', group: 'g/grp' }], resolver)).lanes.length, 2);
});

test('a failed list read keeps the last list', async () => {
  let t = 0;
  let fail = false;
  const resolver = createGroupResolver({
    client: groupClient((q) => { if (fail) throw new GitlabError('GitLab responded 500', 500); return twoProjects[q.page]; }),
    ttlMs: 1000, now: () => t,
  });
  await resolver.projects('g/grp');
  fail = true;
  t = 5000;
  assert.equal((await resolver.projects('g/grp')).length, 3);
});

test('a group that cannot be read becomes a group error, not a crash', async () => {
  const err = new GitlabError('GitLab responded 429', 429);
  err.retryAfterSec = 30;
  const resolver = createGroupResolver({ client: groupClient(err) });
  const { lanes, groups } = await expandWatches([{ id: 'g1', group: 'g/grp' }], resolver);
  assert.equal(lanes.length, 0);
  assert.equal(groups[0].error, 'GitLab responded 429');
  assert.equal(groups[0].retryAfterSec, 30);
});

test('an auth error is not hidden', async () => {
  const resolver = createGroupResolver({ client: groupClient(new GitlabAuthError()) });
  await assert.rejects(expandWatches([{ id: 'g1', group: 'g/grp' }], resolver), GitlabAuthError);
});

test('an excluded subgroup hides every project under it, and groups list the excluded paths', async () => {
  const resolver = createGroupResolver({ client: groupClient(twoProjects) });
  const { lanes, groups } = await expandWatches([{ id: 'g1', group: 'g/grp', excluded: ['g/grp/sub', 'g/grp/empty'] }], resolver);
  assert.deepEqual(lanes.map((l) => l.project), ['g/grp/api']);
  assert.deepEqual(groups[0].excluded, ['g/grp/sub', 'g/grp/empty']);
});

test('excluding g/grp/a does not hide g/grp/ab', async () => {
  const resolver = createGroupResolver({ client: groupClient({ 1: { data: [
    { path_with_namespace: 'g/grp/a/x', default_branch: 'main' },
    { path_with_namespace: 'g/grp/ab', default_branch: 'main' },
  ], nextPage: null } }) });
  const { lanes } = await expandWatches([{ id: 'g1', group: 'g/grp', excluded: ['g/grp/a'] }], resolver);
  assert.deepEqual(lanes.map((l) => l.project), ['g/grp/ab']);
});

test('clear() forces a new read but keeps the last list if that read fails', async () => {
  let fail = false;
  const calls = { list: 0 };
  const resolver = createGroupResolver({
    client: groupClient((q) => { if (fail) throw new GitlabError('GitLab responded 429', 429); return twoProjects[q.page]; }, calls),
    ttlMs: 60_000,
  });
  await resolver.projects('g/grp');
  resolver.clear();
  fail = true;
  assert.equal((await resolver.projects('g/grp')).length, 3);
  assert.equal(calls.list, 2);
});

test('a 429 on a list read keeps the last list and still reports Retry-After', async () => {
  let t = 0;
  let fail = false;
  const resolver = createGroupResolver({
    client: groupClient((q) => {
      if (fail) { const e = new GitlabError('GitLab responded 429', 429); e.retryAfterSec = 30; throw e; }
      return twoProjects[q.page];
    }),
    ttlMs: 1000, now: () => t,
  });
  const watch = [{ id: 'g1', group: 'g/grp' }];
  const first = await expandWatches(watch, resolver);
  fail = true;
  t = 5000;
  const { lanes, groups } = await expandWatches(watch, resolver);
  assert.equal(lanes.length, first.lanes.length);
  assert.equal(groups[0].retryAfterSec, 30);
  assert.equal(groups[0].error, null);
});

test('a loaded list older than the TTL is read again, and a failed read falls back to it', async () => {
  const t = 1_000_000;
  const loaded = [{ path: 'g/grp/old', defaultBranch: 'main' }];
  const calls = { list: 0 };
  const resolver = createGroupResolver({ client: groupClient(new GitlabError('boom', 500), calls), now: () => t });
  resolver.load([['g/grp', { at: t - 10 * 60_000, projects: loaded }]]);
  assert.deepEqual(await resolver.projects('g/grp'), loaded);
  assert.equal(calls.list, 1);
  assert.deepEqual(resolver.dump(), [['g/grp', { at: t - 10 * 60_000, projects: loaded }]]);
});
