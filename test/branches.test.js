import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBranchResolver, expandActiveBranches, branchLaneId, parseBranchLaneId } from '../src/branches.js';
import { GitlabError, GitlabAuthError } from '../src/gitlab-client.js';

const NOW = Date.parse('2026-12-11T12:00:00Z');

// Answers the project lookup with its default branch (not counted in calls) and the branch list.
function branchClient(list, calls = [], projectCalls = []) {
  return {
    calls,
    async rest(path, query) {
      if (!path.endsWith('/pipelines')) {
        projectCalls.push(path);
        return { default_branch: 'main' };
      }
      calls.push({ path, query });
      if (list instanceof Error) throw list;
      return list;
    },
  };
}

const twoBranches = [
  { ref: 'main', updated_at: '2026-12-11T11:00:00Z' },
  { ref: 'feature/checkout', updated_at: '2026-12-10T09:00:00Z' },
  { ref: 'hotfix/42', updated_at: '2026-12-06T09:00:00Z' },
];

test('branch lane ids join the base lane id and the branch with a space', () => {
  assert.equal(branchLaneId('g1:top/app', 'feature/x'), 'g1:top/app feature/x');
  assert.deepEqual(parseBranchLaneId('g1:top/app feature/x'), { baseId: 'g1:top/app', branch: 'feature/x' });
  assert.equal(parseBranchLaneId('g1:top/app'), null);
});

test('an active-branches lane becomes one branch lane per active branch', async () => {
  const calls = [];
  const resolver = createBranchResolver({ client: branchClient(twoBranches, calls), now: () => NOW });
  const base = { id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7, excluded: ['hotfix/42'] } };
  const { lanes, branchSets } = await expandActiveBranches([{ id: 'w0', project: 'g/x', ref: { type: 'branch', name: 'main' } }, base], resolver);
  assert.deepEqual(lanes.map((l) => [l.id, l.ref]), [
    ['w0', { type: 'branch', name: 'main' }],
    ['w1 main', { type: 'branch', name: 'main' }],
    ['w1 feature/checkout', { type: 'branch', name: 'feature/checkout' }],
  ]);
  assert.deepEqual(lanes[1].parent, { id: 'w1', project: 'g/orders', ref: base.ref, defaultBranch: 'main' });
  assert.deepEqual(branchSets, [{ id: 'w1', project: 'g/orders', ref: base.ref, count: 2, error: null, defaultBranch: 'main' }]);
  assert.equal(calls[0].path, '/projects/g%2Forders/pipelines');
  assert.deepEqual(calls[0].query, {
    scope: 'branches', updated_after: '2026-12-04T12:00:00.000Z', order_by: 'updated_at', sort: 'desc', per_page: 100,
  });
});

test('a group member keeps its group on every branch lane', async () => {
  const resolver = createBranchResolver({ client: branchClient(twoBranches.slice(0, 1)), now: () => NOW });
  const member = { id: 'g1:top/app', project: 'top/app', ref: { type: 'active-branches', days: 30 }, group: { id: 'g1', path: 'top' } };
  const { lanes } = await expandActiveBranches([member], resolver);
  assert.deepEqual(lanes[0].group, { id: 'g1', path: 'top' });
  assert.deepEqual(lanes[0].parent.group, { id: 'g1', path: 'top' });
  assert.equal(lanes[0].id, 'g1:top/app main');
});

test('the branch list is cached for the TTL', async () => {
  let t = NOW;
  const calls = [];
  const resolver = createBranchResolver({ client: branchClient(twoBranches, calls), ttlMs: 1000, now: () => t });
  const base = [{ id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7 } }];
  await expandActiveBranches(base, resolver);
  await expandActiveBranches(base, resolver);
  assert.equal(calls.length, 1);
  t += 1000;
  await expandActiveBranches(base, resolver);
  assert.equal(calls.length, 2);
});

test('a failed branch read becomes an error of the set, an auth error is thrown', async () => {
  const err = new GitlabError('GitLab responded 429', 429);
  err.retryAfterSec = 20;
  const { lanes, branchSets } = await expandActiveBranches(
    [{ id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7 } }],
    createBranchResolver({ client: branchClient(err) }),
  );
  assert.equal(lanes.length, 0);
  assert.equal(branchSets[0].error, 'GitLab responded 429');
  assert.equal(branchSets[0].retryAfterSec, 20);
  await assert.rejects(expandActiveBranches(
    [{ id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7 } }],
    createBranchResolver({ client: branchClient(new GitlabAuthError()) }),
  ), GitlabAuthError);
});

test('clear() forces a new branch read but keeps the last list if that read fails', async () => {
  let fail = false;
  const calls = [];
  const client = { async rest(path, query) { calls.push(query); if (fail) throw new GitlabError('GitLab responded 429', 429); return twoBranches; } };
  const resolver = createBranchResolver({ client, now: () => NOW });
  await resolver.branches('g/orders', 7);
  resolver.clear();
  fail = true;
  assert.deepEqual(await resolver.branches('g/orders', 7), ['main', 'feature/checkout', 'hotfix/42']);
  assert.equal(calls.length, 2);
});

test('the default branch comes first, and the project lookup is cached', async () => {
  const projectCalls = [];
  const resolver = createBranchResolver({
    client: branchClient([{ ref: 'feature/a' }, { ref: 'main' }, { ref: 'feature/b' }], [], projectCalls),
    now: () => NOW,
  });
  const base = [{ id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 1 } }];
  const { lanes } = await expandActiveBranches(base, resolver);
  assert.deepEqual(lanes.map((l) => l.ref.name), ['main', 'feature/a', 'feature/b']);
  assert.equal(lanes[0].parent.defaultBranch, 'main');
  resolver.clear();
  await expandActiveBranches(base, resolver);
  assert.deepEqual(projectCalls, ['/projects/g%2Forders']);
});
