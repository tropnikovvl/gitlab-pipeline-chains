import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLookupQuery, parseLookup, lookupStarts } from '../src/lookup.js';
import { GitlabComplexityError, GitlabError, GitlabNotFoundError } from '../src/gitlab-client.js';

const items = [
  { key: 'a', project: 'g/app', ref: { type: 'branch', name: 'main' } },
  { key: 'b', project: 'g/lib', ref: { type: 'tag', name: 'v1' } },
];

test('the lookup query has one alias per item and its variables', () => {
  const { query, variables } = buildLookupQuery(items);
  assert.match(query, /^query Lookup\(\$p0: ID!, \$r0: String, \$p1: ID!, \$r1: String\)/);
  assert.match(query, /l0: project\(fullPath: \$p0\) \{ pipelines\(ref: \$r0, first: 1\) \{ nodes \{ iid status updatedAt \} \} \}/);
  // A tag looks only at tag pipelines, like `scope=tags` in REST.
  assert.match(query, /l1: project\(fullPath: \$p1\) \{ pipelines\(ref: \$r1, scope: TAGS, first: 1\)/);
  assert.deepEqual(variables, { p0: 'g/app', r0: 'main', p1: 'g/lib', r1: 'v1' });
});

test('parseLookup gives the newest pipeline, null for no pipeline and an error for a missing project', () => {
  const three = [...items, { key: 'c', project: 'g/gone', ref: { type: 'branch', name: 'main' } }];
  const map = parseLookup(three, {
    l0: { pipelines: { nodes: [{ iid: '7', status: 'RUNNING', updatedAt: '2026-12-11T10:00:00Z' }] } },
    l1: { pipelines: { nodes: [] } },
    l2: null,
  });
  assert.deepEqual(map.get('a'), { iid: '7', status: 'running', updatedAt: '2026-12-11T10:00:00Z' });
  assert.equal(map.get('b'), null);
  assert.ok(map.get('c').error instanceof GitlabNotFoundError);
  assert.match(map.get('c').error.message, /g\/gone/);
});

// Answers each alias with a pipeline whose iid is the alias number, and records the batch sizes.
function batchClient({ fail = () => null } = {}) {
  const sizes = [];
  return {
    sizes,
    async graphqlPartial(query, variables) {
      const n = Object.keys(variables).filter((k) => k.startsWith('p')).length;
      const problem = fail(n, variables);
      if (problem) throw problem;
      sizes.push(n);
      const data = {};
      for (let i = 0; i < n; i += 1) data[`l${i}`] = { pipelines: { nodes: [{ iid: variables[`r${i}`], status: 'SUCCESS', updatedAt: 't' }] } };
      return { data, errors: [] };
    },
  };
}

const many = (n) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, project: `g/p${i}`, ref: { type: 'branch', name: String(i) } }));

test('45 items with batch 20 make 3 queries', async () => {
  const c = batchClient();
  const map = await lookupStarts(c, many(45), { batch: 20 });
  assert.deepEqual(c.sizes.sort((a, b) => b - a), [20, 20, 5]);
  assert.equal(map.size, 45);
  assert.equal(map.get('k44').iid, '44');
});

test('a complexity error splits the batch in two and retries', async () => {
  const c = batchClient({ fail: (n) => (n > 10 ? new GitlabComplexityError('Query has complexity of 300, which exceeds max complexity of 250') : null) });
  const map = await lookupStarts(c, many(20), { batch: 20 });
  assert.deepEqual(c.sizes, [10, 10]);
  assert.equal(map.get('k19').iid, '19');
});

test('one failing alias does not drop the others', async () => {
  const c = {
    async graphqlPartial() {
      return {
        data: { l0: null, l1: { pipelines: { nodes: [{ iid: '3', status: 'FAILED', updatedAt: 't' }] } } },
        errors: [{ message: 'Internal server error', path: ['l0', 'pipelines'] }],
      };
    },
  };
  const map = await lookupStarts(c, items);
  assert.ok(map.get('a').error instanceof GitlabError);
  assert.match(map.get('a').error.message, /Internal server error/);
  assert.deepEqual(map.get('b'), { iid: '3', status: 'failed', updatedAt: 't' });
});

test('a failed query gives its error to every item of that batch only', async () => {
  const c = batchClient({ fail: (n, v) => (v.p0 === 'g/p0' ? new GitlabError('GitLab responded 500', 500) : null) });
  const map = await lookupStarts(c, many(3), { batch: 2 });
  assert.equal(map.get('k0').error.status, 500);
  assert.equal(map.get('k1').error.status, 500);
  assert.equal(map.get('k2').iid, '2');
});

test('an error without a path gives its message to the empty aliases, not "not found"', () => {
  const map = parseLookup(items, { l0: null, l1: { pipelines: { nodes: [] } } }, [{ message: 'Timeout on validation of query' }]);
  assert.ok(map.get('a').error instanceof GitlabError);
  assert.match(map.get('a').error.message, /Timeout on validation/);
  assert.equal(map.get('b'), null);
});
