import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCloneDeps } from '../src/clone-deps.js';
import { GitlabError, GitlabNotFoundError } from '../src/gitlab-client.js';

const BASE = 'https://gitlab.com';
const clone = { variable: 'ORIGIN_CLONE_URL', branchFrom: ['CI_COMMIT_TAG', 'RELEASE_REVISION'], jobPattern: /deploy/i };
const STARTED = '2026-12-11T10:00:00Z';

function deployNode({ project = 'top/app', id = 500, ref = 'v1.4.0', tag = true, jobStatus = 'success', startedAt = STARTED, jobName = 'deploy-prod', children = [] } = {}) {
  return {
    kind: 'pipeline', id: `gid://gitlab/Ci::Pipeline/${id}`, iid: String(id), project, ref, tag, status: 'success',
    stages: [{ name: 'build', jobs: [{ name: 'compile', status: 'success', startedAt: '2026-12-11T09:00:00Z' }] },
      { name: 'deploy', jobs: [{ name: jobName, status: jobStatus, startedAt }] }],
    children,
  };
}

const resolver = (map = { 'top/app': 'gitlab.com/top/conf.git' }) => ({
  async resolve(project) {
    const v = map[project];
    if (v === undefined) return null;
    return typeof v === 'string' ? { value: v, scope: 'top' } : v;
  },
});

// A push event of the cloned project, newest first in a list.
const push = (at, ref, sha, { type = 'branch', action = 'pushed' } = {}) =>
  ({ created_at: at, push_data: { ref, ref_type: type, commit_to: sha, action } });
const commit = (sha) => ({ id: sha, committed_date: '2026-12-11T09:30:00Z', web_url: `${BASE}/top/conf/-/commit/${sha}` });

// events: project -> [push events]; commits: `${project}#${ref_name}` -> [commit] (the fallback by date)
// pipelineVars: pipeline id -> [{ key, value }]; heads: `${project}#${branch}` -> sha (branches only)
// shaPipelines: sha -> { iid, status }; failRest(path) / failGraphql(name): an Error to throw, or null
// tags: `${project}#${name}` -> { target, commit: { id } } (an annotated tag has a target of its own)
function fakeClient({ events = {}, commits = {}, tags = {}, pipelineVars = {}, heads = {}, shaPipelines = {}, failRest = () => null, failGraphql = () => null } = {}) {
  const rest = [];
  const graphql = [];
  return {
    restCalls: rest,
    graphqlCalls: graphql,
    calls: () => rest.length + graphql.length,
    async rest(path, query) {
      rest.push({ path, query });
      const failure = failRest(path, query);
      if (failure) throw failure;
      let m = path.match(/^\/projects\/([^/]+)\/events$/);
      if (m) return events[decodeURIComponent(m[1])] ?? [];
      m = path.match(/^\/projects\/([^/]+)\/repository\/commits$/);
      if (m) {
        const list = commits[`${decodeURIComponent(m[1])}#${query.ref_name}`];
        if (list === undefined) throw new GitlabNotFoundError();
        return list;
      }
      m = path.match(/^\/projects\/([^/]+)\/repository\/tags\/([^/]+)$/);
      if (m) {
        const tag = tags[`${decodeURIComponent(m[1])}#${decodeURIComponent(m[2])}`];
        if (!tag) throw new GitlabNotFoundError();
        return tag;
      }
      m = path.match(/^\/projects\/([^/]+)\/pipelines\/(\d+)\/variables$/);
      if (m) return pipelineVars[m[2]] ?? [];
      throw new Error(`unexpected REST ${path}`);
    },
    async graphqlPartial(query, vars) {
      const name = query.match(/^query (\w+)/)[1];
      graphql.push({ name, vars, query });
      const failure = failGraphql(name);
      if (failure) throw failure;
      const data = {};
      for (let i = 0; vars[`p${i}`] !== undefined; i++) {
        if (name === 'Heads') {
          const sha = heads[`${vars[`p${i}`]}#${vars[`r${i}`]}`];
          data[`h${i}`] = { repository: { tree: sha ? { lastCommit: { sha, committedDate: '2026-12-11T11:00:00Z', webPath: `/x/-/commit/${sha}` } } : null } };
        } else if (name === 'ShaPipelines') {
          const p = shaPipelines[vars[`s${i}`]];
          const nodes = p ? [{ iid: p.iid, status: p.status, path: `/${vars[`p${i}`]}/-/pipelines/${p.iid}` }] : [];
          data[`s${i}`] = { ref: { nodes }, any: { nodes } };
        } else throw new Error(`unexpected query ${name}`);
      }
      return { data, errors: [] };
    },
  };
}

function make(client, variables = resolver()) {
  let t = Date.parse('2026-12-11T12:00:00Z');
  const deps = createCloneDeps({ client, variables, clone, gitlabUrl: BASE, now: () => t });
  return { deps, advance: (ms) => { t += ms; } };
}

const restTo = (client, part) => client.restCalls.filter((r) => r.path.includes(part));

test('tag pipeline: the commit of the last push of the tag before the clone, and its pipeline', async () => {
  const sha = 'a1b2c3d4e5f6a7b8';
  const client = fakeClient({
    events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', sha, { type: 'tag', action: 'created' })] },
    shaPipelines: { [sha]: { iid: '77', status: 'SUCCESS' } },
  });
  const node = deployNode();
  await make(client).deps.attach(node);
  const [events] = restTo(client, '/events');
  assert.equal(events.path, '/projects/top%2Fconf/events');
  assert.deepEqual(events.query, { action: 'pushed', before: '2026-12-12', per_page: 100 });
  assert.deepEqual(node.uses, [{
    project: 'top/conf', branch: 'v1.4.0', refType: 'tag', sha, exact: true,
    pushedAt: '2026-12-11T09:00:00Z', nearPushAt: null, committedAt: null,
    commitUrl: `${BASE}/top/conf/-/commit/${sha}`,
    pipeline: { iid: '77', status: 'success', webUrl: `${BASE}/top/conf/-/pipelines/77` },
    changedAfter: false, checkError: null, problem: null,
  }]);
  // A tag does not move: no head query.
  assert.deepEqual(client.graphqlCalls.map((c) => c.name), ['ShaPipelines']);
  // The pipeline of the cloned ref comes first: one commit can have pipelines of several refs.
  assert.equal(client.graphqlCalls[0].vars.r0, 'v1.4.0');
});

test('branch pipeline reads RELEASE_REVISION; a push after the clone is ignored and sets changedAfter', async () => {
  const client = fakeClient({
    pipelineVars: { 500: [{ key: 'OTHER', value: 'x' }, { key: 'RELEASE_REVISION', value: 'release-7' }] },
    // A rebase pushed after the clone, with an old commit date: still after the clone.
    events: { 'top/conf': [push('2026-12-11T10:30:00Z', 'release-7', 'rebased0'), push('2026-12-11T09:00:00Z', 'release-7', 'cafe0000')] },
    heads: { 'top/conf#release-7': 'rebased0' },
  });
  const node = deployNode({ ref: 'main', tag: false });
  await make(client).deps.attach(node);
  assert.ok(client.restCalls.some((r) => r.path === '/projects/top%2Fapp/pipelines/500/variables'));
  const [dep] = node.uses;
  assert.equal(dep.branch, 'release-7');
  assert.equal(dep.refType, 'branch');
  assert.equal(dep.sha, 'cafe0000');
  assert.equal(dep.changedAfter, true);
  // The head query asks for the branch only, so a tag with the same name does not answer it.
  assert.match(client.graphqlCalls.find((c) => c.name === 'Heads').query, /refType: HEADS/);
});

test('a branch and a tag with the same name: git clone -b takes the branch', async () => {
  const client = fakeClient({
    events: { 'top/conf': [push('2026-12-11T09:30:00Z', 'v2', 'tag00000', { type: 'tag', action: 'created' }), push('2026-12-11T09:00:00Z', 'v2', 'branch00')] },
    heads: { 'top/conf#v2': 'branch00' },
  });
  const node = deployNode({ ref: 'v2' });
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].sha, 'branch00');
  assert.equal(node.uses[0].refType, 'branch');
});

test("a branch removed before the clone, with no commit and no tag, gives 'branch not found'", async () => {
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:30:00Z', 'v1.4.0', null, { action: 'removed' }), push('2026-12-11T09:00:00Z', 'v1.4.0', 'old00000')] } });
  const node = deployNode();
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].problem, 'branch not found');
});

test('without a push event the commit is picked by date: the branch first, then the tag', async () => {
  const client = fakeClient({ commits: { 'top/conf#refs/heads/v1.4.0': [], 'top/conf#refs/tags/v1.4.0': [commit('tagged00')] } });
  const node = deployNode();
  await make(client).deps.attach(node);
  const calls = restTo(client, '/repository/commits').map((r) => r.query);
  assert.deepEqual(calls, [
    { ref_name: 'refs/heads/v1.4.0', until: STARTED, per_page: 1 },
    { ref_name: 'refs/tags/v1.4.0', per_page: 1 },
  ]);
  assert.equal(node.uses[0].sha, 'tagged00');
  assert.equal(node.uses[0].refType, 'tag');
  assert.equal(node.uses[0].exact, false);
  assert.equal(node.uses[0].committedAt, '2026-12-11T09:30:00Z');
});

test("no tag and no RELEASE_REVISION gives 'branch unknown', and the child still resolves", async () => {
  const child = deployNode({ project: 'top/app', id: 501 });
  const node = deployNode({ ref: 'main', tag: false, children: [{ kind: 'stub', reason: 'x', children: [child] }] });
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'beef0000', { type: 'tag' })] } });
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].problem, 'branch unknown');
  assert.equal(node.uses[0].project, 'top/conf');
  assert.equal(child.uses[0].sha, 'beef0000');
});

test("clone job manual gives 'not cloned yet' and no commit call", async () => {
  const client = fakeClient();
  const node = deployNode({ jobStatus: 'manual', startedAt: null });
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].problem, 'not cloned yet');
  assert.equal(node.uses[0].branch, 'v1.4.0');
  assert.equal(node.uses[0].sha, null);
  assert.equal(client.calls(), 0);
});

test("no event and no commit gives 'branch not found', and so does a 404", async () => {
  const client = fakeClient({ commits: { 'top/conf#refs/heads/v1.4.0': [], 'top/conf#refs/tags/v1.4.0': [] } });
  const a = deployNode();
  const b = deployNode({ id: 600, ref: 'v9' });
  await make(client).deps.attach([a, b]);
  assert.equal(a.uses[0].problem, 'branch not found');
  assert.equal(b.uses[0].problem, 'branch not found');
  assert.equal(client.graphqlCalls.length, 0);
});

test('a project without the variable, or a pipeline without a clone job, gets no uses', async () => {
  const client = fakeClient();
  const plain = deployNode({ project: 'top/lib' });
  const build = deployNode({ jobName: 'compile-2' });
  await make(client).deps.attach([plain, build]);
  assert.equal(plain.uses, undefined);
  assert.equal(build.uses, undefined);
  assert.equal(client.calls(), 0);
});

test('a variable error or a pending variable shows as a problem', async () => {
  const client = fakeClient();
  const a = deployNode({ project: 'top/locked' });
  const b = deployNode({ project: 'top/later' });
  await make(client, resolver({ 'top/locked': { error: 'no access to ORIGIN_CLONE_URL' }, 'top/later': { pending: true } })).deps.attach([a, b]);
  assert.equal(a.uses[0].problem, 'no access to ORIGIN_CLONE_URL');
  assert.equal(b.uses[0].problem, 'variable pending');
});

test('two deploy nodes cost 1 heads query and 1 sha pipeline query', async () => {
  const client = fakeClient({
    events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000'), push('2026-12-11T09:00:00Z', 'v2', 'bbbb0000')] },
    heads: { 'top/conf#v1.4.0': 'aaaa0000', 'top/conf#v2': 'bbbb0000' },
  });
  const a = deployNode();
  const b = deployNode({ id: 501, ref: 'v2' });
  await make(client).deps.attach([a, b]);
  assert.deepEqual(client.graphqlCalls.map((c) => c.name).sort(), ['Heads', 'ShaPipelines']);
  assert.equal(a.uses[0].sha, 'aaaa0000');
  assert.equal(b.uses[0].sha, 'bbbb0000');
});

test('a second attach within 5 min makes no GitLab call for a finished clone, force reads the head again', async () => {
  const client = fakeClient({
    events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000')] },
    heads: { 'top/conf#v1.4.0': 'aaaa0000' }, shaPipelines: { aaaa0000: { iid: '1', status: 'SUCCESS' } },
  });
  const { deps, advance } = make(client);
  await deps.attach(deployNode());
  const n = client.calls();
  advance(60_000);
  const again = deployNode();
  await deps.attach(again);
  assert.equal(client.calls(), n);
  assert.equal(again.uses[0].sha, 'aaaa0000');
  await deps.attach(deployNode(), { force: true });
  assert.equal(client.graphqlCalls.filter((c) => c.name === 'Heads').length, 2);
  advance(5 * 60_000);
  await deps.attach(deployNode());
  assert.equal(client.graphqlCalls.filter((c) => c.name === 'Heads').length, 3);
});

test('a running commit pipeline is read again', async () => {
  const shaPipelines = { aaaa0000: { iid: '1', status: 'RUNNING' } };
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000')] }, heads: { 'top/conf#v1.4.0': 'aaaa0000' }, shaPipelines });
  const { deps } = make(client);
  await deps.attach(deployNode());
  shaPipelines.aaaa0000 = { iid: '1', status: 'SUCCESS' };
  const node = deployNode();
  await deps.attach(node);
  assert.equal(node.uses[0].pipeline.status, 'success');
});

test('a 429 of the heads query is thrown after the nodes got their deps', async () => {
  const limited = Object.assign(new GitlabError('GitLab responded 429', 429), { retryAfterSec: 30 });
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000')] }, failGraphql: (name) => (name === 'Heads' ? limited : null) });
  const node = deployNode();
  await assert.rejects(make(client).deps.attach(node), (e) => e.status === 429);
  assert.equal(node.uses[0].sha, 'aaaa0000');
});

test('a failed check of the head and the commit pipeline is shown as checkError', async () => {
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000')] }, failGraphql: () => new GitlabError('GitLab responded 502', 502) });
  const node = deployNode();
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].checkError, 'GitLab responded 502');
  assert.equal(node.uses[0].pipeline, null);
  assert.equal(node.uses[0].changedAfter, false);
});

test('a node keeps its last uses when a 429 stops its resolution', async () => {
  const limited = Object.assign(new GitlabError('GitLab responded 429', 429), { retryAfterSec: 30 });
  const client = fakeClient({ failRest: (path) => (path.includes('/events') ? limited : null) });
  const node = deployNode();
  const old = [{ project: 'top/conf', sha: 'old00000' }];
  node.uses = old;
  await assert.rejects(make(client).deps.attach(node), (e) => e.status === 429);
  assert.equal(node.uses, old);
});

test('a 403 of the cloned project is kept for 1 hour, a 5xx for 5 min', async () => {
  let failure = new GitlabError('GitLab responded 403', 403);
  const client = fakeClient({ failRest: (path) => (path.includes('/events') ? failure : null) });
  const { deps, advance } = make(client);
  const node = deployNode();
  await deps.attach(node);
  assert.equal(node.uses[0].problem, 'no access to top/conf');
  advance(30 * 60_000);
  await deps.attach(deployNode());
  assert.equal(restTo(client, '/events').length, 1);
  advance(31 * 60_000);
  failure = new GitlabError('GitLab responded 502', 502);
  const later = deployNode();
  await deps.attach(later);
  assert.equal(restTo(client, '/events').length, 2);
  assert.equal(later.uses[0].problem, 'GitLab responded 502');
  advance(4 * 60_000);
  await deps.attach(deployNode());
  assert.equal(restTo(client, '/events').length, 2);
  advance(60_000);
  await deps.attach(deployNode());
  assert.equal(restTo(client, '/events').length, 3);
});

test('a commit without a pipeline is asked again after 5 min', async () => {
  const shaPipelines = {};
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000', { type: 'tag' })] }, shaPipelines });
  const { deps, advance } = make(client);
  await deps.attach(deployNode());
  shaPipelines.aaaa0000 = { iid: '3', status: 'SUCCESS' };
  advance(60_000);
  const early = deployNode();
  await deps.attach(early);
  assert.equal(early.uses[0].pipeline, null);
  advance(5 * 60_000);
  const later = deployNode();
  await deps.attach(later);
  assert.equal(later.uses[0].pipeline.status, 'success');
});

test('a deploy job that has not run on a branch pipeline costs no call', async () => {
  const client = fakeClient({ pipelineVars: { 500: [{ key: 'RELEASE_REVISION', value: 'release-7' }] } });
  const node = deployNode({ ref: 'main', tag: false, jobStatus: 'manual', startedAt: null });
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].problem, 'not cloned yet');
  assert.equal(node.uses[0].branch, null);
  assert.equal(client.calls(), 0);
});

test('REST reads stop at the budget of a refresh: the rest show commit pending until the next one', async () => {
  // Branch events: one REST call per node (a tag also needs the tag and a branch check).
  const events = { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1', 'aaaa0000'), push('2026-12-11T09:00:00Z', 'v2', 'bbbb0000')] };
  const client = fakeClient({ events });
  const { deps } = make(client);
  const a = deployNode({ ref: 'v1' });
  const b = deployNode({ id: 501, ref: 'v2' });
  await deps.attach([a, b], { budget: { left: 1 } });
  assert.equal(restTo(client, '/events').length, 1);
  assert.deepEqual([a, b].map((n) => n.uses[0].problem).sort(), ['commit pending', null].sort());
  const c = deployNode({ id: 501, ref: 'v2' });
  await deps.attach(c, { budget: { left: 1 } });
  assert.equal(c.uses[0].sha, 'bbbb0000');
});

test('offline attach makes no GitLab call and fills new nodes from the caches', async () => {
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000')] }, heads: { 'top/conf#v1.4.0': 'bbbb0000' }, shaPipelines: { aaaa0000: { iid: '1', status: 'RUNNING' } } });
  const { deps, advance } = make(client);
  await deps.attach(deployNode());
  const n = client.calls();
  advance(10 * 60_000);
  const rebuilt = deployNode();
  await deps.attach(rebuilt, { offline: true });
  assert.equal(client.calls(), n);
  assert.equal(rebuilt.uses[0].sha, 'aaaa0000');
  assert.equal(rebuilt.uses[0].changedAfter, true);
  assert.equal(rebuilt.uses[0].pipeline.status, 'running');
});

test('the clone children of the last refresh are not resolved again', async () => {
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000', { type: 'tag' })] } });
  // A cloned pipeline that has a deploy job of its own, in a project with the variable.
  const old = { ...deployNode({ project: 'top/app', id: 900 }), viaClone: true, useIndex: 0 };
  const node = deployNode({ children: [old] });
  await make(client).deps.attach(node);
  assert.equal(old.uses, undefined);
  assert.equal(restTo(client, '/events').length, 1);
});

test('the clone job is the matching job that ran last, also after a manual one', async () => {
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000', { type: 'tag' })] } });
  const node = deployNode();
  node.stages = [
    { name: 'review', jobs: [{ name: 'deploy-review', status: 'manual', startedAt: null }] },
    { name: 'prod', jobs: [{ name: 'deploy', status: 'success', startedAt: STARTED }, { name: 'deploy-notify', status: 'success', startedAt: '2026-12-11T09:59:00Z' }] },
  ];
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].problem, null);
  assert.equal(node.uses[0].sha, 'aaaa0000');
  assert.equal(restTo(client, '/events')[0].query.before, '2026-12-12');
});

test('without CLONE_JOB every pipeline of a project with the variable clones at the pipeline start', async () => {
  // A push at 09:00 lands after the pipeline start (08:45) and before the deploy job start (10:00).
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'late0000'), push('2026-12-11T08:30:00Z', 'v1.4.0', 'early000')] } });
  const deps = createCloneDeps({ client, variables: resolver(), clone: { ...clone, jobPattern: null }, gitlabUrl: BASE, now: () => Date.parse('2026-12-11T12:00:00Z') });
  const node = { ...deployNode({ jobName: 'compile-2' }), startedAt: '2026-12-11T08:45:00Z' };
  const waiting = { ...deployNode({ id: 501, jobName: 'compile-2' }), startedAt: null };
  await deps.attach([node, waiting]);
  assert.equal(node.uses[0].sha, 'early000');
  assert.equal(restTo(client, '/events')[0].query.before, '2026-12-12');
  assert.equal(waiting.uses[0].problem, 'not cloned yet');
});

test('each REST call of a commit lookup counts, and a spent budget is not kept as a failure', async () => {
  const client = fakeClient({ commits: { 'top/conf#refs/heads/v1.4.0': [], 'top/conf#refs/tags/v1.4.0': [commit('tagged00')] } });
  const { deps } = make(client);
  const node = deployNode();
  const budget = { left: 2 };
  await deps.attach(node, { budget });
  // events and refs/heads: 2 calls; refs/tags would be the third.
  assert.equal(node.uses[0].problem, 'commit pending');
  assert.equal(budget.left, 0);
  const again = deployNode();
  await deps.attach(again, { budget: { left: 3 } });
  assert.equal(again.uses[0].sha, 'tagged00');
});

test('a removed branch falls back to a tag of the same name', async () => {
  const client = fakeClient({
    events: { 'top/conf': [push('2026-12-11T09:30:00Z', 'v2', null, { action: 'removed' })] },
    commits: { 'top/conf#refs/heads/v2': [], 'top/conf#refs/tags/v2': [commit('tagged00')] },
  });
  const node = deployNode({ ref: 'v2' });
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].sha, 'tagged00');
  assert.equal(node.uses[0].refType, 'tag');
});

test('a push event within 10 s after the clone start makes the commit not exact', async () => {
  // GitLab writes the event a few seconds after the push: this push may be before the clone.
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T10:00:04Z', 'v1.4.0', 'new00000'), push('2026-12-11T09:00:00Z', 'v1.4.0', 'old00000')] } });
  const node = deployNode();
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].sha, 'old00000');
  assert.equal(node.uses[0].exact, false);
  assert.equal(node.uses[0].nearPushAt, '2026-12-11T10:00:04Z');
});

test('an annotated tag: the push event has the tag object, the commit comes from the tag', async () => {
  const client = fakeClient({
    events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'tagobj00', { type: 'tag', action: 'created' })] },
    tags: { 'top/conf#v1.4.0': { target: 'tagobj00', commit: { id: 'commit00' } } },
  });
  const node = deployNode();
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].sha, 'commit00');
  assert.equal(node.uses[0].commitUrl, `${BASE}/top/conf/-/commit/commit00`);
});

test('a tag event without a branch event in the window still checks the branch first', async () => {
  // git clone -b takes a branch before a tag of the same name, even an old branch.
  const client = fakeClient({
    events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'release-1', 'tag00000', { type: 'tag', action: 'created' })] },
    commits: { 'top/conf#refs/heads/release-1': [commit('branch00')] },
  });
  const node = deployNode({ ref: 'release-1' });
  await make(client).deps.attach(node);
  assert.equal(node.uses[0].sha, 'branch00');
  assert.equal(node.uses[0].refType, 'branch');
  assert.equal(node.uses[0].exact, false);
});

test('a commit read in the first seconds after the clone start is read again later', async () => {
  // GitLab writes the push event a few seconds late: a read this early can miss it.
  let t = Date.parse(STARTED) + 3_000;
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000', { type: 'tag' })] } });
  const deps = createCloneDeps({ client, variables: resolver(), clone, gitlabUrl: BASE, now: () => t });
  await deps.attach(deployNode());
  t += 60_000;
  await deps.attach(deployNode());
  assert.equal(restTo(client, '/events').length, 2);
  t += 60_000;
  await deps.attach(deployNode());
  assert.equal(restTo(client, '/events').length, 2);
});

test('sweep drops the cache entries that were not used for 30 min', async () => {
  const client = fakeClient({ events: { 'top/conf': [push('2026-12-11T09:00:00Z', 'v1.4.0', 'aaaa0000', { type: 'tag' })] } });
  const { deps, advance } = make(client);
  await deps.attach(deployNode());
  advance(10 * 60_000);
  deps.sweep();
  await deps.attach(deployNode());
  assert.equal(restTo(client, '/events').length, 1);
  advance(31 * 60_000);
  deps.sweep();
  await deps.attach(deployNode());
  assert.equal(restTo(client, '/events').length, 2);
});

const resolvedDep = { project: 'top/conf', branch: 'v1', refType: 'branch', sha: 'aaaa0000', problem: null };

test('a pending dep keeps the resolved uses the node already has', async () => {
  const node = deployNode({ project: 'top/later' });
  node.uses = [resolvedDep];
  await make(fakeClient(), resolver({ 'top/later': { pending: true } })).deps.attach([node]);
  assert.equal(node.uses[0].sha, 'aaaa0000');
  assert.equal(node.uses[0].problem, null);
});

test('a pending dep takes the resolved uses of the same pipeline from the last refresh', async () => {
  const node = deployNode({ project: 'top/later' });
  const previous = new Map([[`top/later#${node.iid}`, [resolvedDep]]]);
  await make(fakeClient(), resolver({ 'top/later': { pending: true } })).deps.attach([node], { previous });
  assert.equal(node.uses[0].sha, 'aaaa0000');
  assert.equal(node.uses[0].problem, null);
});

test('kept uses of a pending dep still get the head and commit pipeline checks', async () => {
  const node = deployNode({ project: 'top/later' });
  node.uses = [{ ...resolvedDep, changedAfter: false, pipeline: { iid: '1', status: 'running', webUrl: null } }];
  const client = fakeClient({ heads: { 'top/conf#v1': 'bbbb0000' }, shaPipelines: { aaaa0000: { iid: 9, status: 'SUCCESS' } } });
  await make(client, resolver({ 'top/later': { pending: true } })).deps.attach([node]);
  assert.equal(node.uses[0].changedAfter, true);
  assert.equal(node.uses[0].pipeline.status, 'success');
  assert.equal(client.restCalls.length, 0);
});

test('a pending dep without resolved uses before still shows pending', async () => {
  const node = deployNode({ project: 'top/later' });
  node.uses = [{ ...resolvedDep, problem: 'variable pending' }];
  await make(fakeClient(), resolver({ 'top/later': { pending: true } })).deps.attach([node]);
  assert.equal(node.uses[0].problem, 'variable pending');
});
