import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBranchResolver, expandActiveBranches, branchLaneId, parseBranchLaneId } from '../src/branches.js';
import { GitlabError, GitlabAuthError } from '../src/gitlab-client.js';

const NOW = Date.parse('2026-12-11T12:00:00Z');

const node = (ref, iid, updatedAt, status = 'SUCCESS') => ({ iid: String(iid), ref, status, updatedAt });

const twoBranches = [
  node('feature/checkout', 3, '2026-12-10T09:00:00Z'),
  node('main', 5, '2026-12-11T11:00:00Z'),
  node('hotfix/42', 2, '2026-12-06T09:00:00Z', 'FAILED'),
];

// Answers Branches queries: projects maps a project path to its pipelines, or to an Error.
function branchClient(projects, { rootRef = 'main' } = {}) {
  const queries = [];
  return {
    queries,
    async graphqlPartial(query, vars) {
      queries.push({ query, vars });
      const data = {};
      for (let i = 0; vars[`p${i}`] !== undefined; i += 1) {
        const list = projects[vars[`p${i}`]];
        if (list instanceof Error) throw list;
        data[`b${i}`] = list ? { repository: { rootRef }, pipelines: { nodes: list } } : null;
      }
      return { data, errors: [] };
    },
  };
}

test('branch lane ids join the base lane id and the branch with a space', () => {
  assert.equal(branchLaneId('g1:top/app', 'feature/x'), 'g1:top/app feature/x');
  assert.deepEqual(parseBranchLaneId('g1:top/app feature/x'), { baseId: 'g1:top/app', branch: 'feature/x' });
  assert.equal(parseBranchLaneId('g1:top/app'), null);
});

test('an active-branches lane becomes one branch lane per active branch, with its start pipeline', async () => {
  const client = branchClient({ 'g/orders': twoBranches });
  const resolver = createBranchResolver({ client, now: () => NOW });
  const base = { id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7, excluded: ['hotfix/42'] } };
  const { lanes, branchSets } = await expandActiveBranches([{ id: 'w0', project: 'g/x', ref: { type: 'branch', name: 'main' } }, base], resolver);
  assert.deepEqual(lanes.map((l) => [l.id, l.ref]), [
    ['w0', { type: 'branch', name: 'main' }],
    ['w1 main', { type: 'branch', name: 'main' }],
    ['w1 feature/checkout', { type: 'branch', name: 'feature/checkout' }],
  ]);
  assert.deepEqual(lanes[1].start, { iid: '5', status: 'success', updatedAt: '2026-12-11T11:00:00Z' });
  assert.equal(lanes[0].start, undefined);
  assert.deepEqual(lanes[1].parent, { id: 'w1', project: 'g/orders', ref: base.ref, defaultBranch: 'main' });
  assert.deepEqual(branchSets, [{ id: 'w1', project: 'g/orders', ref: base.ref, count: 2, error: null, defaultBranch: 'main' }]);
  assert.match(client.queries[0].query, /b0: project\(fullPath: \$p0\) \{ repository \{ rootRef \} pipelines\(scope: BRANCHES, updatedAfter: \$u0, first: 100\)/);
  assert.deepEqual(client.queries[0].vars, { p0: 'g/orders', u0: '2026-12-04T12:00:00.000Z' });
});

test('two active-branches projects cost one query', async () => {
  const client = branchClient({ 'g/a': twoBranches, 'g/b': twoBranches.slice(1, 2) });
  const { lanes } = await expandActiveBranches([
    { id: 'a', project: 'g/a', ref: { type: 'active-branches', days: 7 } },
    { id: 'b', project: 'g/b', ref: { type: 'active-branches', days: 7 } },
  ], createBranchResolver({ client, now: () => NOW }));
  assert.equal(client.queries.length, 1);
  assert.deepEqual(lanes.map((l) => l.id), ['a main', 'a feature/checkout', 'a hotfix/42', 'b main']);
});

test('the default branch comes from rootRef and comes first, the others newest first', async () => {
  const client = branchClient({ 'g/a': [node('feature/a', 1, '2026-12-11T09:00:00Z'), node('develop', 2, '2026-12-10T09:00:00Z'), node('feature/b', 3, '2026-12-11T10:00:00Z')] }, { rootRef: 'develop' });
  const { lanes, branchSets } = await expandActiveBranches([{ id: 'a', project: 'g/a', ref: { type: 'active-branches', days: 1 } }],
    createBranchResolver({ client, now: () => NOW }));
  assert.deepEqual(lanes.map((l) => l.ref.name), ['develop', 'feature/b', 'feature/a']);
  assert.equal(branchSets[0].defaultBranch, 'develop');
  assert.equal(lanes[0].parent.defaultBranch, 'develop');
});

test('a group member keeps its group on every branch lane', async () => {
  const resolver = createBranchResolver({ client: branchClient({ 'top/app': twoBranches.slice(1, 2) }), now: () => NOW });
  const member = { id: 'g1:top/app', project: 'top/app', ref: { type: 'active-branches', days: 30 }, group: { id: 'g1', path: 'top' } };
  const { lanes } = await expandActiveBranches([member], resolver);
  assert.deepEqual(lanes[0].group, { id: 'g1', path: 'top' });
  assert.deepEqual(lanes[0].parent.group, { id: 'g1', path: 'top' });
  assert.equal(lanes[0].id, 'g1:top/app main');
});

test('a failed branch read becomes an error of the set, an auth error is thrown', async () => {
  const err = new GitlabError('GitLab responded 429', 429);
  err.retryAfterSec = 20;
  const base = [{ id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7 } }];
  const { lanes, branchSets } = await expandActiveBranches(base, createBranchResolver({ client: branchClient({ 'g/orders': err }) }));
  assert.equal(lanes.length, 0);
  assert.equal(branchSets[0].error, 'GitLab responded 429');
  assert.equal(branchSets[0].retryAfterSec, 20);
  await assert.rejects(expandActiveBranches(base, createBranchResolver({ client: branchClient({ 'g/orders': new GitlabAuthError() }) })), GitlabAuthError);
});

test('a project that is not visible gives an error of its set only', async () => {
  const { lanes, branchSets } = await expandActiveBranches([
    { id: 'a', project: 'g/gone', ref: { type: 'active-branches', days: 7 } },
    { id: 'b', project: 'g/b', ref: { type: 'active-branches', days: 7 } },
  ], createBranchResolver({ client: branchClient({ 'g/b': twoBranches.slice(1, 2) }), now: () => NOW }));
  assert.match(branchSets[0].error, /g\/gone/);
  assert.deepEqual(lanes.map((l) => l.id), ['b main']);
});

test('a failed read keeps the last branch list, without start pipelines', async () => {
  const projects = { 'g/orders': twoBranches };
  const resolver = createBranchResolver({ client: branchClient(projects), now: () => NOW });
  const base = [{ id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7 } }];
  await expandActiveBranches(base, resolver);
  projects['g/orders'] = new GitlabError('GitLab responded 500', 500);
  const { lanes, branchSets } = await expandActiveBranches(base, resolver);
  assert.deepEqual(lanes.map((l) => l.ref.name), ['main', 'feature/checkout', 'hotfix/42']);
  assert.equal(lanes[0].start, undefined);
  assert.equal(branchSets[0].error, null);
});

test('preferLast reuses a known branch list and reads only unknown projects', async () => {
  const client = branchClient({ 'g/a': twoBranches, 'g/b': twoBranches.slice(1, 2) });
  const resolver = createBranchResolver({ client, now: () => NOW });
  const a = { id: 'a', project: 'g/a', ref: { type: 'active-branches', days: 7 } };
  const b = { id: 'b', project: 'g/b', ref: { type: 'active-branches', days: 7 } };
  await expandActiveBranches([a], resolver);
  const { lanes } = await expandActiveBranches([a, b], resolver, { preferLast: true });
  assert.deepEqual(client.queries.map((q) => q.vars.p0), ['g/a', 'g/b']);
  assert.equal(lanes.find((l) => l.id === 'a main').start, undefined);
  assert.equal(lanes.find((l) => l.id === 'b main').start.iid, '5');
});

test('a 429 on the branch query keeps the last list and still reports Retry-After', async () => {
  const projects = { 'g/orders': twoBranches };
  const resolver = createBranchResolver({ client: branchClient(projects), now: () => NOW });
  const base = [{ id: 'w1', project: 'g/orders', ref: { type: 'active-branches', days: 7 } }];
  await expandActiveBranches(base, resolver);
  const err = new GitlabError('GitLab responded 429', 429);
  err.retryAfterSec = 30;
  projects['g/orders'] = err;
  const { lanes, branchSets } = await expandActiveBranches(base, resolver);
  assert.equal(lanes.length, 3);
  assert.equal(branchSets[0].retryAfterSec, 30);
});

test('a loaded branch list is used with preferLast and when a read fails', async () => {
  const value = { defaultBranch: 'main', branches: [{ name: 'main', iid: '5', status: 'SUCCESS', updatedAt: 'x' }] };
  const a = createBranchResolver({ client: branchClient({}), now: () => NOW });
  a.load([['g/app#3', value]]);
  const kept = await a.read([{ key: 'k', project: 'g/app', days: 3 }], { preferLast: true });
  assert.deepEqual(kept.get('k'), { defaultBranch: 'main', branches: [{ name: 'main' }] });
  const b = createBranchResolver({ client: branchClient({ 'g/app': new GitlabError('boom', 500) }), now: () => NOW });
  b.load(a.dump());
  const fallback = await b.read([{ key: 'k', project: 'g/app', days: 3 }]);
  assert.deepEqual(fallback.get('k'), { defaultBranch: 'main', branches: [{ name: 'main' }] });
});
