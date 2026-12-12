import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVariableResolver } from '../src/variables.js';
import { GitlabError, GitlabNotFoundError } from '../src/gitlab-client.js';

const KEY = 'ORIGIN_CLONE_URL';

// values: { 'project:a/b/app': 'x', 'group:a': 'y', 'group:a/b': Error } — anything else is a 404.
function fakeClient(values) {
  const reads = [];
  return {
    reads,
    async rest(path) {
      const m = path.match(/^\/(projects|groups)\/([^/]+)\/variables\/([^/]+)$/);
      assert.ok(m, `unexpected path ${path}`);
      const scope = `${m[1] === 'projects' ? 'project' : 'group'}:${decodeURIComponent(m[2])}`;
      reads.push(scope);
      const v = values[scope];
      if (v instanceof Error) throw v;
      if (v === undefined) throw new GitlabNotFoundError();
      return { key: decodeURIComponent(m[3]), value: v };
    },
  };
}

test('project value wins over group', async () => {
  const client = fakeClient({ 'project:a/app': 'gitlab.com/x/conf.git', 'group:a': 'other' });
  const r = createVariableResolver({ client });
  assert.deepEqual(await r.resolve('a/app', KEY), { value: 'gitlab.com/x/conf.git', scope: 'project' });
  assert.deepEqual(client.reads, ['project:a/app']);
});

test('falls through 404 to the nearest group', async () => {
  const client = fakeClient({ 'group:a': 'gitlab.com/x/conf.git' });
  const r = createVariableResolver({ client });
  assert.deepEqual(await r.resolve('a/b/app', KEY), { value: 'gitlab.com/x/conf.git', scope: 'a' });
  assert.deepEqual(client.reads, ['project:a/b/app', 'group:a/b', 'group:a']);
});

test('two projects of one group share the group read', async () => {
  const client = fakeClient({ 'group:a': 'v' });
  const r = createVariableResolver({ client });
  const [x, y] = await Promise.all([r.resolve('a/x', KEY), r.resolve('a/y', KEY)]);
  assert.equal(x.value, 'v');
  assert.equal(y.value, 'v');
  assert.equal(client.reads.filter((s) => s === 'group:a').length, 1);
});

test('defined nowhere gives null and is cached for 1 hour', async () => {
  let t = 0;
  const client = fakeClient({});
  const r = createVariableResolver({ client, now: () => t });
  assert.equal(await r.resolve('a/app', KEY), null);
  assert.equal(client.reads.length, 2);
  t = 3_599_000;
  assert.equal(await r.resolve('a/app', KEY), null);
  assert.equal(client.reads.length, 2);
  t = 3_600_001;
  r.startRefresh();
  assert.equal(await r.resolve('a/app', KEY), null);
  assert.equal(client.reads.length, 4);
});

test('a 403 (a Developer token) goes on to the parent groups, and nothing readable gives null', async () => {
  const denied = () => new GitlabError('GitLab responded 403', 403);
  const client = fakeClient({ 'project:a/b/app': denied(), 'group:a/b': denied(), 'group:a': 'v', 'project:c/app': denied(), 'group:c': denied() });
  const r = createVariableResolver({ client });
  assert.deepEqual(await r.resolve('a/b/app', KEY), { value: 'v', scope: 'a' });
  // A project that the token cannot read gets no line: most such projects do not clone anything.
  assert.equal(await r.resolve('c/app', KEY), null);
});

test('a 429 is thrown', async () => {
  const limited = Object.assign(new GitlabError('GitLab responded 429', 429), { retryAfterSec: 30 });
  const r = createVariableResolver({ client: fakeClient({ 'project:a/app': limited }) });
  await assert.rejects(r.resolve('a/app', KEY), (e) => e.status === 429);
});

test('budget: the 21st read in one refresh gives pending, startRefresh restores it', async () => {
  const values = {};
  for (let i = 0; i < 21; i++) values[`project:g${i}/app`] = `v${i}`;
  const client = fakeClient(values);
  const r = createVariableResolver({ client });
  r.startRefresh();
  for (let i = 0; i < 20; i++) assert.equal((await r.resolve(`g${i}/app`, KEY)).value, `v${i}`);
  assert.deepEqual(await r.resolve('g20/app', KEY), { pending: true });
  assert.equal(client.reads.length, 20);
  r.startRefresh();
  assert.equal((await r.resolve('g20/app', KEY)).value, 'v20');
});

test('a 5xx gives an error and is read again next time', async () => {
  let fail = true;
  const client = {
    reads: 0,
    async rest() {
      this.reads += 1;
      if (fail) throw new GitlabError('GitLab responded 502', 502);
      return { value: 'v' };
    },
  };
  const r = createVariableResolver({ client });
  assert.deepEqual(await r.resolve('a/app', KEY), { error: 'GitLab responded 502' });
  fail = false;
  assert.deepEqual(await r.resolve('a/app', KEY), { value: 'v', scope: 'project' });
});

test('a 409 (one key in several environment scopes) reads the scope * in the same read slot', async () => {
  const reads = [];
  const client = {
    async rest(path, query) {
      reads.push(query ?? null);
      if (!query) throw new GitlabError('GitLab responded 409', 409);
      assert.deepEqual(query, { 'filter[environment_scope]': '*' });
      return { value: 'gitlab.com/x/conf.git' };
    },
  };
  const r = createVariableResolver({ client, readsPerRefresh: 1 });
  assert.deepEqual(await r.resolve('a/app', KEY), { value: 'gitlab.com/x/conf.git', scope: 'project' });
  assert.equal(reads.length, 2);
});

test('a 409 without a * scope gives an error that is kept like a 403', async () => {
  let n = 0;
  const client = {
    async rest(path, query) {
      n += 1;
      if (!query) throw new GitlabError('GitLab responded 409', 409);
      throw new GitlabNotFoundError();
    },
  };
  const r = createVariableResolver({ client });
  assert.deepEqual(await r.resolve('a/app', KEY), { error: 'ORIGIN_CLONE_URL has several environment scopes and none is *' });
  await r.resolve('a/app', KEY);
  assert.equal(n, 2);
});

test('ensureBudget gives a lane refresh reads after a full refresh spent them', async () => {
  const values = {};
  for (let i = 0; i < 3; i++) values[`project:g${i}/app`] = `v${i}`;
  const r = createVariableResolver({ client: fakeClient(values), readsPerRefresh: 2 });
  await r.resolve('g0/app', KEY);
  await r.resolve('g1/app', KEY);
  assert.deepEqual(await r.resolve('g2/app', KEY), { pending: true });
  r.ensureBudget(1);
  assert.equal((await r.resolve('g2/app', KEY)).value, 'v2');
});

test('an expired value is used while the budget is spent, and read again in a later refresh', async () => {
  let t = 0;
  const client = fakeClient({ 'project:a/app': 'v1' });
  const r = createVariableResolver({ client, now: () => t, readsPerRefresh: 1 });
  assert.equal((await r.resolve('a/app', KEY)).value, 'v1');
  t = 3_600_001;
  r.startRefresh(0);
  assert.deepEqual(await r.resolve('a/app', KEY), { value: 'v1', scope: 'project' });
  assert.equal(client.reads.length, 1);
  r.startRefresh();
  await r.resolve('a/app', KEY);
  assert.equal(client.reads.length, 2);
});
