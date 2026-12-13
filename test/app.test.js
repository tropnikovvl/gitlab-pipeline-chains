import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { readSnapshot } from '../src/snapshot.js';
import { GitlabError, GitlabAuthError, GitlabNotFoundError } from '../src/gitlab-client.js';
import { createLogger } from '../src/log.js';
import { standardChain, fakeGraphqlClient, pipeline, job } from './fixtures/pipelines.js';

const PUBLIC = new URL('../public/', import.meta.url).pathname;

async function start({ watches = [], rest, restPage, raw, branches, heads, shaPipeline, clone, pipelines = standardChain(), rateLimit = {}, options = {}, gate = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'app-'));
  const watchesPath = join(dir, 'watches.json');
  if (raw !== undefined) await writeFile(watchesPath, raw);
  else await writeFile(watchesPath, JSON.stringify(watches));
  // Start pipelines come from the `rest` callback of each test, as the REST list of a ref.
  const latest = async (project, ref) => (await rest(`/projects/${encodeURIComponent(project)}/pipelines`, { ref: ref.name }))[0]?.iid ?? null;
  const gql = fakeGraphqlClient(pipelines, { latest, branches, heads, shaPipeline });
  let requests = 0;
  // Like a real HTTP call, each answer comes in a later turn of the event loop.
  const count = (fn) => async (...args) => {
    requests += 1;
    await new Promise((r) => setImmediate(r));
    // gate: a test holds every GitLab answer until it opens the gate.
    if (gate) await gate.promise;
    return fn(...args);
  };
  const client = {
    graphql: count(gql.graphql),
    graphqlPartial: count(gql.graphqlPartial),
    rest: count(async (path, query) => rest(path, query)),
    restPage: count(async (path, query) => (restPage ? restPage(path, query) : { data: [], nextPage: null })),
    stats: () => ({ requests, remaining: null, resetAt: null, ...rateLimit }),
  };
  const config = { token: 't', gitlabUrl: 'https://gitlab.com', port: 0, watchesPath, clone: clone ?? { variable: null, branchFrom: [], jobPattern: /deploy/i } };
  const app = createApp({ config, client, publicDir: PUBLIC, ...options });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, dir, watchesPath, app, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const getChains = async (s) => (await fetch(`${s.base}/api/chains`)).json();
const refreshOne = (s, id) => fetch(`${s.base}/api/chains/${id}/refresh`, { method: 'POST' });
const patchRef = (s, id, ref) => fetch(`${s.base}/api/watches/${id}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ref }),
});

test('POST pipeline link on tag -> latest-tag watch', async (t) => {
  const s = await start({ rest: () => ({ tag: true, ref: 'v1' }) });
  t.after(s.close);
  const res = await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r/-/pipelines/5' });
  assert.equal(res.status, 201);
  const { added: [w], skipped } = await res.json();
  assert.deepEqual(skipped, []);
  assert.equal(w.project, 'g/r');
  assert.deepEqual(w.ref, { type: 'latest-tag' });
  assert.equal(w.id.length, 8);
  assert.deepEqual(await (await fetch(`${s.base}/api/watches`)).json(), [w]);
});

test('POST pipeline link on branch -> branch watch', async (t) => {
  const paths = [];
  const s = await start({ rest: (p) => { paths.push(p); return { tag: false, ref: 'develop' }; } });
  t.after(s.close);
  const { added: [w] } = await (await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r/-/pipelines/5' })).json();
  assert.deepEqual(w.ref, { type: 'branch', name: 'develop' });
  assert.equal(paths[0], '/projects/g%2Fr/pipelines/5');
});

test('POST project link -> default_branch', async (t) => {
  const s = await start({ rest: () => ({ default_branch: 'master' }) });
  t.after(s.close);
  const { added: [w] } = await (await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r' })).json();
  assert.deepEqual(w.ref, { type: 'branch', name: 'master' });
});

test('POST with explicit ref overrides the default branch', async (t) => {
  const s = await start({ rest: () => ({ default_branch: 'master' }) });
  t.after(s.close);
  const { added: [w] } = await (await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r', ref: { type: 'latest-tag' } })).json();
  assert.deepEqual(w.ref, { type: 'latest-tag' });
});

test('POST invalid explicit ref -> 400', async (t) => {
  const s = await start({ rest: () => ({ default_branch: 'master' }) });
  t.after(s.close);
  const res = await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r', ref: { type: 'branch', name: '' } });
  assert.equal(res.status, 400);
});

test('POST same project and ref twice -> second is skipped', async (t) => {
  const s = await start({ rest: () => ({ default_branch: 'main' }) });
  t.after(s.close);
  await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r' });
  const res = await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { added: [], skipped: ['g/r'] });
  assert.equal((await (await fetch(`${s.base}/api/watches`)).json()).length, 1);
});

const groupRest = (path) => {
  if (path === '/projects/g%2Fgrp') throw new GitlabNotFoundError();
  if (path === '/groups/g%2Fgrp') return { id: 77, full_path: 'g/grp' };
  throw new Error('unexpected ' + path);
};
const groupPages = {
  1: { data: [
    { path_with_namespace: 'g/grp/api', default_branch: 'main' },
    { path_with_namespace: 'g/grp/empty', default_branch: null },
  ], nextPage: 2 },
  2: { data: [{ path_with_namespace: 'g/grp/sub/web', default_branch: 'develop' }], nextPage: null },
};

test('POST group link -> one group watch, a second add is skipped', async (t) => {
  const s = await start({ rest: groupRest, restPage: (_, q) => groupPages[q.page] });
  t.after(s.close);
  const res = await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/groups/g/grp/-/shared' });
  assert.equal(res.status, 201);
  const { added: [w] } = await res.json();
  assert.equal(w.group, 'g/grp');
  assert.equal(w.project, undefined);
  const again = await (await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/grp' })).json();
  assert.deepEqual(again, { added: [], skipped: ['g/grp'] });
});

// A group "group" with three projects of the standard chain fixture.
const chainGroupRest = (path) => {
  if (path === '/groups/group') return { id: 5 };
  if (path === '/projects/group%2Fbackend/pipelines') return [{ iid: 4812 }];
  if (path === '/projects/group%2Fdeploy/pipelines') return [{ iid: 991 }];
  if (path === '/projects/group%2Fdocs/pipelines') return [{ iid: 207 }];
  throw new Error('unexpected ' + path);
};
let chainGroupProjects = ['group/backend', 'group/deploy', 'group/docs'];
const chainGroupPage = () => ({
  data: chainGroupProjects.map((p) => ({ path_with_namespace: p, default_branch: 'main' })),
  nextPage: null,
});
const groupWatch = [{ id: 'g1', group: 'group' }];

test('GET /api/chains expands a group watch into member lanes', async (t) => {
  chainGroupProjects = ['group/backend', 'group/deploy', 'group/docs'];
  const s = await start({ watches: groupWatch, rest: chainGroupRest, restPage: chainGroupPage });
  t.after(s.close);
  const { entries, groups } = await getChains(s);
  assert.deepEqual(entries.map((e) => e.watch.id), ['g1:group/backend', 'g1:group/deploy', 'g1:group/docs']);
  assert.deepEqual(entries[0].watch.group, { id: 'g1', path: 'group' });
  assert.equal(entries[1].chain.project, 'group/backend');
  assert.deepEqual(groups, [{ id: 'g1', path: 'group', count: 3, error: null, excluded: [] }]);
});

test('a new project in the group appears after the group TTL', async (t) => {
  chainGroupProjects = ['group/backend'];
  const s = await start({ watches: groupWatch, rest: chainGroupRest, restPage: chainGroupPage, options: { cacheMs: 0, groupTtlMs: 0 } });
  t.after(s.close);
  assert.equal((await getChains(s)).entries.length, 1);
  chainGroupProjects = ['group/backend', 'group/docs'];
  assert.equal((await getChains(s)).entries.length, 2);
});

test('PATCH on a member stores an override in the group watch', async (t) => {
  chainGroupProjects = ['group/backend', 'group/deploy'];
  const s = await start({ watches: groupWatch, rest: (p, q) => (p.endsWith('/pipelines') ? [{ iid: q.ref === 'v1' ? 4812 : 991 }] : chainGroupRest(p)), restPage: chainGroupPage });
  t.after(s.close);
  const res = await patchRef(s, encodeURIComponent('g1:group/deploy'), { type: 'tag', name: 'v1' });
  assert.equal(res.status, 200);
  const [saved] = await (await fetch(`${s.base}/api/watches`)).json();
  assert.deepEqual(saved.overrides, { 'group/deploy': { type: 'tag', name: 'v1' } });
  const { entries } = await getChains(s);
  assert.deepEqual(entries[1].watch.ref, { type: 'tag', name: 'v1' });
});

test('DELETE on a member hides it, DELETE on the group removes the group', async (t) => {
  chainGroupProjects = ['group/backend', 'group/deploy'];
  const s = await start({ watches: groupWatch, rest: chainGroupRest, restPage: chainGroupPage });
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/watches/${encodeURIComponent('g1:group/deploy')}`, { method: 'DELETE' })).status, 204);
  const [saved] = await (await fetch(`${s.base}/api/watches`)).json();
  assert.deepEqual(saved.excluded, ['group/deploy']);
  assert.deepEqual((await getChains(s)).entries.map((e) => e.watch.project), ['group/backend']);
  assert.equal((await fetch(`${s.base}/api/watches/g1`, { method: 'DELETE' })).status, 204);
  assert.deepEqual((await getChains(s)).entries, []);
});

test('refresh and refs work for a member lane', async (t) => {
  chainGroupProjects = ['group/backend'];
  const s = await start({ watches: groupWatch, rest: (p, q) => {
    if (p === '/projects/group%2Fbackend/repository/branches') return [{ name: 'main', default: true }];
    if (p === '/projects/group%2Fbackend/repository/tags') return [];
    return chainGroupRest(p, q);
  }, restPage: chainGroupPage });
  t.after(s.close);
  const id = encodeURIComponent('g1:group/backend');
  const { entry } = await (await refreshOne(s, id)).json();
  assert.equal(entry.chain.project, 'group/backend');
  assert.deepEqual((await (await fetch(`${s.base}/api/watches/${id}/refs`)).json()).branches, ['main']);
});

test('a group that cannot be read shows its error in groups', async (t) => {
  const s = await start({ watches: [{ id: 'g1', group: 'gone' }], rest: () => { throw new GitlabNotFoundError(); } });
  t.after(s.close);
  const { entries, groups } = await getChains(s);
  assert.deepEqual(entries, []);
  assert.match(groups[0].error, /404/);
});

test('POST link to nothing visible -> 400', async (t) => {
  const s = await start({ rest: () => { throw new GitlabNotFoundError(); } });
  t.after(s.close);
  const res = await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/none' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /No project or group "g\/none"/);
});

test('POST bad url -> 400', async (t) => {
  const s = await start({ rest: () => ({}) });
  t.after(s.close);
  const res = await post(`${s.base}/api/watches`, { url: 'https://github.com/a/b' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /does not point to a project/);
});

test('DELETE removes watch, unknown id -> 404', async (t) => {
  const s = await start({ watches: [{ id: 'a1', project: 'g/r', ref: { type: 'latest-tag' } }], rest: () => [] });
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/watches/a1`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await (await fetch(`${s.base}/api/watches`)).json(), []);
  assert.equal((await fetch(`${s.base}/api/watches/a1`, { method: 'DELETE' })).status, 404);
});

const twoWatches = [
  { id: 'bad', project: 'g/bad', ref: { type: 'branch', name: 'main' } },
  { id: 'ok', project: 'group/backend', ref: { type: 'branch', name: 'main' } },
];

test('GET /api/chains: one lane fails with 500, other lane ok', async (t) => {
  const s = await start({ watches: twoWatches, rest: (p) => {
    if (p.includes('g%2Fbad')) throw new GitlabError('GitLab responded 500', 500);
    return [{ iid: 4812 }];
  } });
  t.after(s.close);
  const res = await fetch(`${s.base}/api/chains`);
  assert.equal(res.status, 200);
  const { entries, rateLimitedUntil } = await res.json();
  assert.equal(rateLimitedUntil, null);
  assert.match(entries[0].error, /500/);
  assert.equal(entries[0].chain, null);
  assert.equal(entries[1].chain.project, 'group/backend');
  assert.equal(entries[1].error, null);
  assert.equal(entries[1].viaTriggerToken, false);
  assert.equal(entries[1].watch.id, 'ok');
});

test('GET /api/chains: fetch rejection -> lane error, status 200', async (t) => {
  const s = await start({ watches: [twoWatches[0]], rest: () => { throw new GitlabError('GitLab is unreachable: fetch failed', 0); } });
  t.after(s.close);
  const res = await fetch(`${s.base}/api/chains`);
  assert.equal(res.status, 200);
  assert.match((await res.json()).entries[0].error, /unreachable/);
});

test('GET /api/chains: no pipelines -> an empty lane, not an error', async (t) => {
  const s = await start({ watches: [twoWatches[1]], rest: () => [] });
  t.after(s.close);
  const [entry] = (await (await fetch(`${s.base}/api/chains`)).json()).entries;
  assert.equal(entry.error, null);
  assert.equal(entry.empty, true);
  assert.equal(entry.chain, null);
});

test('GET /api/chains: auth error -> 401 with token message', async (t) => {
  const s = await start({ watches: twoWatches, rest: () => { throw new GitlabAuthError(); } });
  t.after(s.close);
  const res = await fetch(`${s.base}/api/chains`);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'The token is invalid or lacks the read_api scope');
});

test('broken watches.json -> 500 JSON, server keeps serving', async (t) => {
  const s = await start({ raw: '[{ nope', rest: () => [] });
  t.after(s.close);
  const res = await fetch(`${s.base}/api/chains`);
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /watches\.json/);
  assert.equal((await fetch(`${s.base}/`)).status, 200);
});

test('GET / serves index.html as text/html', async (t) => {
  const s = await start({ rest: () => [] });
  t.after(s.close);
  const res = await fetch(`${s.base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(await res.text(), /<title>GitLab pipeline chains<\/title>/);
});

test('unknown path -> 404', async (t) => {
  const s = await start({ rest: () => [] });
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/../../etc/passwd`)).status, 404);
  assert.equal((await fetch(`${s.base}/server.js`)).status, 404);
});


test('GET /api/chains twice within the cache time calls GitLab once', async (t) => {
  let calls = 0;
  const s = await start({ watches: [twoWatches[1]], rest: () => { calls += 1; return [{ iid: 4812 }]; } });
  t.after(s.close);
  await Promise.all([getChains(s), getChains(s)]);
  await getChains(s);
  assert.equal(calls, 1);
});

test('POST /api/watches clears the chains cache', async (t) => {
  let calls = 0;
  const s = await start({ watches: [twoWatches[1]], rest: (p) => {
    if (p === '/projects/g%2Fnew') return { default_branch: 'main' };
    calls += 1;
    return [{ iid: 4812 }];
  } });
  t.after(s.close);
  await getChains(s);
  await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/new' });
  const { entries } = await getChains(s);
  assert.equal(entries.length, 2);
  assert.equal(calls, 3);
});

test('429 keeps the last good chain, marks it stale and pauses GitLab calls', async (t) => {
  let limited = false;
  let calls = 0;
  const s = await start({
    watches: [twoWatches[1]],
    options: { cacheMs: 0 },
    rest: () => {
      calls += 1;
      if (limited) { const e = new GitlabError('GitLab responded 429', 429); e.retryAfterSec = 40; throw e; }
      return [{ iid: 4812 }];
    },
  });
  t.after(s.close);
  const first = await getChains(s);
  assert.equal(first.entries[0].stale, false);
  limited = true;
  const second = await getChains(s);
  assert.equal(second.entries[0].chain.project, 'group/backend');
  assert.equal(second.entries[0].stale, true);
  assert.equal(second.entries[0].error, null);
  assert.ok(second.rateLimitedUntil > Date.now() + 30_000);
  const before = calls;
  const third = await getChains(s);
  assert.equal(calls, before);
  assert.equal(third.entries[0].stale, true);
});

test('429 with no earlier data shows a rate limit error in the lane', async (t) => {
  const s = await start({
    watches: [twoWatches[1]],
    rest: () => { const e = new GitlabError('GitLab responded 429', 429); e.retryAfterSec = 5; throw e; },
  });
  t.after(s.close);
  const { entries, rateLimitedUntil } = await getChains(s);
  assert.match(entries[0].error, /rate limit/);
  assert.ok(rateLimitedUntil > Date.now());
});


test('POST /api/chains/:id/refresh rebuilds one watch past the cache', async (t) => {
  const calls = [];
  const s = await start({ watches: twoWatches, rest: (p) => { calls.push(p); return [{ iid: 4812 }]; } });
  t.after(s.close);
  await getChains(s);
  assert.equal(calls.length, 2);
  const res = await refreshOne(s, 'ok');
  assert.equal(res.status, 200);
  const { entry, rateLimitedUntil } = await res.json();
  assert.equal(entry.watch.id, 'ok');
  assert.equal(entry.chain.project, 'group/backend');
  assert.equal(rateLimitedUntil, null);
  assert.equal(calls.length, 3);
  assert.equal(calls[2], '/projects/group%2Fbackend/pipelines');
});

test('single refresh updates the cached list for other tabs', async (t) => {
  let iid = 4812;
  let calls = 0;
  const s = await start({ watches: [twoWatches[1]], rest: () => { calls += 1; return iid ? [{ iid }] : []; } });
  t.after(s.close);
  await getChains(s);
  iid = 0;
  await refreshOne(s, 'ok');
  const { entries } = await getChains(s);
  assert.equal(entries[0].empty, true);
  assert.equal(calls, 2);
});

test('single refresh of an unknown watch -> 404', async (t) => {
  const s = await start({ watches: [], rest: () => [] });
  t.after(s.close);
  assert.equal((await refreshOne(s, 'nope')).status, 404);
});

test('GET /api/chains?fresh=1 skips the cache', async (t) => {
  let calls = 0;
  const s = await start({ watches: [twoWatches[1]], rest: () => { calls += 1; return [{ iid: 4812 }]; } });
  t.after(s.close);
  await getChains(s);
  await (await fetch(`${s.base}/api/chains?fresh=1`)).json();
  assert.equal(calls, 2);
});

const oneWatch = [{ id: 'w1', project: 'g/r', ref: { type: 'branch', name: 'main' } }];

test('GET /api/watches/:id/refs lists branches and tags with search', async (t) => {
  const seen = [];
  const s = await start({ watches: oneWatch, rest: (path, q) => {
    seen.push({ path, q });
    if (path === '/projects/g%2Fr/repository/branches') return [{ name: 'main', default: true }, { name: 'develop', default: false }];
    if (path === '/projects/g%2Fr/repository/tags') return [{ name: 'v1.1.0' }, { name: 'v1.0.0' }];
    throw new Error('unexpected ' + path);
  } });
  t.after(s.close);
  const res = await fetch(`${s.base}/api/watches/w1/refs?search=v`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { branches: ['main', 'develop'], tags: ['v1.1.0', 'v1.0.0'], defaultBranch: 'main' });
  assert.equal(seen[0].q.search, 'v');
  assert.equal(seen[1].q.order_by, 'updated');
});

test('PATCH /api/watches/:id changes the ref and the next chains use it', async (t) => {
  const refs = [];
  const s = await start({ watches: oneWatch, rest: (path, q) => { refs.push(q?.ref); return [{ iid: 4812 }]; } });
  t.after(s.close);
  await getChains(s);
  const res = await patchRef(s, 'w1', { type: 'tag', name: 'v1.0.0' });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).ref, { type: 'tag', name: 'v1.0.0' });
  const { entries } = await getChains(s);
  assert.deepEqual(entries[0].watch.ref, { type: 'tag', name: 'v1.0.0' });
  assert.deepEqual(refs, ['main', 'v1.0.0']);
});

test('PATCH with an invalid ref -> 400, unknown watch -> 404', async (t) => {
  const s = await start({ watches: oneWatch, rest: () => [] });
  t.after(s.close);
  assert.equal((await patchRef(s, 'w1', { type: 'branch', name: '' })).status, 400);
  assert.equal((await patchRef(s, 'nope', { type: 'latest-tag' })).status, 404);
});

test('DELETE on a subgroup hides all its projects, POST show brings a path back', async (t) => {
  chainGroupProjects = ['group/backend', 'group/sub/deploy', 'group/sub/inner/docs'];
  const rest = (p) => {
    if (p === '/projects/group%2Fsub%2Fdeploy/pipelines') return [{ iid: 991 }];
    if (p === '/projects/group%2Fsub%2Finner%2Fdocs/pipelines') return [{ iid: 207 }];
    return chainGroupRest(p);
  };
  const s = await start({ watches: groupWatch, rest, restPage: chainGroupPage });
  t.after(s.close);
  const sub = encodeURIComponent('g1:group/sub');
  assert.equal((await fetch(`${s.base}/api/watches/${sub}`, { method: 'DELETE' })).status, 204);
  let body = await getChains(s);
  assert.deepEqual(body.entries.map((e) => e.watch.project), ['group/backend']);
  assert.deepEqual(body.groups[0].excluded, ['group/sub']);
  const res = await fetch(`${s.base}/api/watches/${sub}/show`, { method: 'POST' });
  assert.equal(res.status, 204);
  body = await getChains(s);
  assert.equal(body.entries.length, 3);
  assert.deepEqual(body.groups[0].excluded, []);
});

test('POST show on a path that is not hidden -> 404', async (t) => {
  chainGroupProjects = ['group/backend'];
  const s = await start({ watches: groupWatch, rest: chainGroupRest, restPage: chainGroupPage });
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/watches/${encodeURIComponent('g1:group/x')}/show`, { method: 'POST' })).status, 404);
});

test('two adds at the same time are both saved', async (t) => {
  const s = await start({ rest: (p) => ({ default_branch: 'main', path: p }) });
  t.after(s.close);
  await Promise.all(['a', 'b', 'c', 'd'].map((n) => post(`${s.base}/api/watches`, { url: `https://gitlab.com/g/${n}` })));
  const list = await (await fetch(`${s.base}/api/watches`)).json();
  assert.deepEqual(list.map((w) => w.project).sort(), ['g/a', 'g/b', 'g/c', 'g/d']);
});

test('a request with a foreign Host header is refused', async (t) => {
  const s = await start({ rest: () => [] });
  t.after(s.close);
  const port = new URL(s.base).port;
  const status = (host) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/watches', headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(await status('evil.example.com'), 403);
  assert.equal(await status(`evil.example.com:${port}`), 403);
  assert.equal(await status(`localhost:${port}`), 200);
  assert.equal(await status(`127.0.0.1:${port}`), 200);
  assert.equal(await status(`[::1]:${port}`), 200);
});

// group/backend with active branches main and feature/x; both map to the standard chain fixture.
const branchRest = (p) => {
  if (p === '/projects/group%2Fbackend/pipelines') return [{ iid: 4812 }];
  throw new Error('unexpected ' + p);
};
const backendBranches = (project) => (project === 'group/backend' ? ['main', 'feature/x'] : null);
const activeWatch = [{ id: 'w1', project: 'group/backend', ref: { type: 'active-branches', days: 7 } }];

test('GET /api/chains turns an active-branches watch into branch lanes and a branch set', async (t) => {
  const s = await start({ watches: activeWatch, rest: branchRest, branches: backendBranches });
  t.after(s.close);
  const { entries, branchSets } = await getChains(s);
  assert.deepEqual(entries.map((e) => [e.watch.id, e.watch.ref.name]), [['w1 main', 'main'], ['w1 feature/x', 'feature/x']]);
  assert.equal(entries[0].watch.parent.id, 'w1');
  assert.equal(entries[1].chain.project, 'group/backend');
  assert.deepEqual(branchSets.map((b) => [b.id, b.count]), [['w1', 2]]);
});

test('PATCH with an excluded branch hides that branch lane; refresh works for a branch lane', async (t) => {
  const s = await start({ watches: activeWatch, rest: branchRest, branches: backendBranches });
  t.after(s.close);
  const res = await patchRef(s, 'w1', { type: 'active-branches', days: 7, excluded: ['feature/x'] });
  assert.equal(res.status, 200);
  const { entries } = await getChains(s);
  assert.deepEqual(entries.map((e) => e.watch.ref.name), ['main']);
  const { entry } = await (await refreshOne(s, encodeURIComponent('w1 main'))).json();
  assert.equal(entry.watch.ref.name, 'main');
});

test('the ref picker of an active-branches header lists the project refs', async (t) => {
  const s = await start({ watches: activeWatch, rest: (p, q) => {
    if (p === '/projects/group%2Fbackend/repository/branches') return [{ name: 'main', default: true }];
    if (p === '/projects/group%2Fbackend/repository/tags') return [];
    return branchRest(p, q);
  }, branches: backendBranches });
  t.after(s.close);
  const res = await fetch(`${s.base}/api/watches/w1/refs`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).branches, ['main']);
});

test('GET /api/chains?fresh=1 also reads the group project list again', async (t) => {
  chainGroupProjects = ['group/backend'];
  const s = await start({ watches: groupWatch, rest: chainGroupRest, restPage: chainGroupPage });
  t.after(s.close);
  assert.equal((await getChains(s)).entries.length, 1);
  chainGroupProjects = ['group/backend', 'group/docs'];
  assert.equal((await (await fetch(`${s.base}/api/chains?fresh=1`)).json()).entries.length, 2);
});

test('GET /api/chains reports the GitLab requests of the refresh', async (t) => {
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }] });
  t.after(s.close);
  // 1 lookup, the root, then its 2 children in one batched query.
  const first = (await getChains(s)).stats;
  assert.equal(first.gitlabRequests, 3);
  // A cached response repeats the stats of the run that built it.
  assert.deepEqual((await getChains(s)).stats, first);
  // The lane refresh skips the cache: 1 lookup, then the 3 known pipelines in one detail query.
  assert.deepEqual((await (await refreshOne(s, 'ok')).json()).stats, { gitlabRequests: 2 });
});

test('three branch watches find their start pipelines in one lookup query', async (t) => {
  const three = ['a', 'b', 'c'].map((id) => ({ id, project: 'group/backend', ref: { type: 'branch', name: id } }));
  const s = await start({ watches: three, rest: () => [{ iid: 4812 }] });
  t.after(s.close);
  const { entries, stats } = await getChains(s);
  assert.deepEqual(entries.map((e) => e.chain.project), ['group/backend', 'group/backend', 'group/backend']);
  // 1 lookup + 2 batched detail queries of the chain, shared by the three lanes.
  assert.equal(stats.gitlabRequests, 3);
});

test('branch lanes take their start pipelines from the branch query, with no lookup', async (t) => {
  const s = await start({ watches: activeWatch, rest: branchRest, branches: backendBranches });
  t.after(s.close);
  const { entries, stats } = await getChains(s);
  assert.equal(entries[0].watch.start, undefined);
  // 1 branch query + 2 batched detail queries of the chain.
  assert.equal(stats.gitlabRequests, 3);
});

// One lane on group/backend main with a clock the test moves. cacheMs 0: every GET computes.
async function startClock({ pipelines = standardChain(), iid = () => 4812 } = {}) {
  const clock = { t: Date.parse('2026-12-11T12:00:00Z') };
  const s = await start({
    watches: [twoWatches[1]], pipelines, rest: () => [{ iid: iid() }],
    options: { cacheMs: 0, now: () => clock.t },
  });
  return { s, clock };
}

test('a finished chain is reused for 5 minutes: a refresh costs only the lookup', async (t) => {
  const { s, clock } = await startClock();
  t.after(s.close);
  await getChains(s);
  clock.t += 299_000;
  const second = await getChains(s);
  assert.equal(second.stats.gitlabRequests, 1);
  assert.equal(second.entries[0].chain.project, 'group/backend');
  assert.equal(second.entries[0].stale, false);
});

test('after 5 minutes a finished chain is probed again', async (t) => {
  const { s, clock } = await startClock();
  t.after(s.close);
  await getChains(s);
  clock.t += 300_000;
  // 1 lookup + 1 probe of the 2 children.
  assert.equal((await getChains(s)).stats.gitlabRequests, 2);
});

test('a running chain is never reused', async (t) => {
  const list = standardChain();
  list[2].status = 'RUNNING';
  const { s, clock } = await startClock({ pipelines: list });
  t.after(s.close);
  await getChains(s);
  clock.t += 1000;
  // 1 lookup, 1 probe of the finished deploy, and docs in full because it runs.
  assert.equal((await getChains(s)).stats.gitlabRequests, 3);
});

test('a new start pipeline or a changed one ends the reuse at once', async (t) => {
  const list = standardChain();
  list.push({ ...list[0], id: 'gid://gitlab/Ci::Pipeline/group/backend/4813', iid: '4813' });
  let iid = 4812;
  const { s, clock } = await startClock({ pipelines: list, iid: () => iid });
  t.after(s.close);
  await getChains(s);
  clock.t += 1000;
  iid = 4813;
  const next = await getChains(s);
  assert.ok(next.stats.gitlabRequests > 1);
  assert.equal(next.entries[0].chain.iid, '4813');
  clock.t += 1000;
  list[3].updatedAt = '2026-12-11T11:59:00Z';
  assert.ok((await getChains(s)).stats.gitlabRequests > 1);
});

test('fresh=1 and the lane refresh skip the reuse', async (t) => {
  const { s, clock } = await startClock();
  t.after(s.close);
  await getChains(s);
  clock.t += 1000;
  // No reuse and no cache: 1 lookup, then the 3 known pipelines in one detail query.
  assert.equal((await (await fetch(`${s.base}/api/chains?fresh=1`)).json()).stats.gitlabRequests, 2);
  assert.equal((await (await refreshOne(s, 'ok')).json()).stats.gitlabRequests, 2);
});

// Lane "ok" has the finished standard chain, lane "run" a running pipeline of its own.
async function startBudget() {
  const clock = { t: Date.parse('2026-12-11T12:00:00Z') };
  const rateLimit = {};
  const lookups = [];
  const list = [...standardChain(), pipeline({ project: 'g/run', iid: 1, status: 'RUNNING', stages: ['s'], jobs: [] })];
  const s = await start({
    watches: [twoWatches[1], { id: 'run', project: 'g/run', ref: { type: 'branch', name: 'main' } }],
    pipelines: list, rateLimit,
    rest: (p) => { lookups.push(p); return [{ iid: p.includes('g%2Frun') ? 1 : 4812 }]; },
    options: { cacheMs: 0, now: () => clock.t },
  });
  return { s, clock, rateLimit, lookups };
}

test('with fewer than 20 requests left, only running lanes and lanes without a chain are built', async (t) => {
  const { s, clock, rateLimit, lookups } = await startBudget();
  t.after(s.close);
  await getChains(s);
  Object.assign(rateLimit, { remaining: 10, resetAt: clock.t + 30_000 });
  lookups.length = 0;
  const { entries } = await getChains(s);
  assert.deepEqual(lookups, ['/projects/g%2Frun/pipelines']);
  assert.equal(entries[0].stale, true);
  assert.equal(entries[0].chain.project, 'group/backend');
  assert.equal(entries[1].stale, false);
});

test('after resetAt all lanes are built again', async (t) => {
  const { s, clock, rateLimit, lookups } = await startBudget();
  t.after(s.close);
  await getChains(s);
  Object.assign(rateLimit, { remaining: 10, resetAt: clock.t + 30_000 });
  clock.t += 30_000;
  lookups.length = 0;
  const { entries } = await getChains(s);
  assert.equal(lookups.length, 2);
  assert.equal(entries[0].stale, false);
});

test('without RateLimit headers the budget changes nothing', async (t) => {
  const { s, lookups } = await startBudget();
  t.after(s.close);
  await getChains(s);
  lookups.length = 0;
  const { entries } = await getChains(s);
  assert.equal(lookups.length, 2);
  assert.equal(entries[0].stale, false);
});

test('a failed lookup keeps the last chain of the lane as old data', async (t) => {
  let fail = false;
  const s = await start({ watches: [twoWatches[1]], options: { cacheMs: 0 }, rest: () => {
    if (fail) throw new GitlabError('GitLab responded 502', 502);
    return [{ iid: 4812 }];
  } });
  t.after(s.close);
  await getChains(s);
  fail = true;
  const [entry] = (await getChains(s)).entries;
  assert.equal(entry.chain.project, 'group/backend');
  assert.equal(entry.stale, true);
});

test('a canceling chain is not reused as finished', async (t) => {
  const list = standardChain();
  list[2].status = 'CANCELING';
  const { s, clock } = await startClock({ pipelines: list });
  t.after(s.close);
  await getChains(s);
  clock.t += 1000;
  assert.ok((await getChains(s)).stats.gitlabRequests > 1);
});

test('a new start pipeline does not probe the pipelines of the old chain', async (t) => {
  const list = [...standardChain(), pipeline({ project: 'group/backend', iid: 4813, stages: ['s'], jobs: [] })];
  let iid = 4812;
  const { s, clock } = await startClock({ pipelines: list, iid: () => iid });
  t.after(s.close);
  await getChains(s);
  clock.t += 1000;
  iid = 4813;
  // 1 lookup + 1 detail query of the new start, no probe of 4812, 991 and 207.
  assert.equal((await getChains(s)).stats.gitlabRequests, 2);
});

test('the request counts of a full refresh and a lane refresh at the same time stay apart', async (t) => {
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }] });
  t.after(s.close);
  const [full, one] = await Promise.all([getChains(s), (await refreshOne(s, 'ok')).json()]);
  assert.equal(full.stats.gitlabRequests, 3);
  assert.equal(one.stats.gitlabRequests, 3);
});

test('lane state of a lane that is gone is dropped', async (t) => {
  const handler = { app: null };
  const watches = [
    { id: 'bad', project: 'group/backend', ref: { type: 'branch', name: 'dev' } },
    twoWatches[1],
  ];
  const s = await start({ watches, rest: () => [{ iid: 4812 }], options: { cacheMs: 0, expose: handler } });
  t.after(s.close);
  await getChains(s);
  assert.deepEqual(handler.app.laneStateSize(), { lastGood: 2, checks: 2 });
  await fetch(`${s.base}/api/watches/bad`, { method: 'DELETE' });
  await getChains(s);
  assert.deepEqual(handler.app.laneStateSize(), { lastGood: 1, checks: 1 });
});

test('a lane refresh of an active-branches header id -> 404', async (t) => {
  const s = await start({ watches: activeWatch, rest: branchRest, branches: backendBranches });
  t.after(s.close);
  assert.equal((await refreshOne(s, 'w1')).status, 404);
});

test('the cache time counts from the end of a refresh, so a slow refresh is reused', async (t) => {
  const clock = { t: Date.parse('2026-12-11T12:00:00Z') };
  let lookups = 0;
  const s = await start({
    watches: [twoWatches[1]],
    // Each refresh takes 25 s on the clock, longer than the cache time of 20 s.
    rest: () => { lookups += 1; clock.t += 25_000; return [{ iid: 4812 }]; },
    options: { cacheMs: 20_000, now: () => clock.t },
  });
  t.after(s.close);
  await getChains(s);
  clock.t += 19_000;
  await getChains(s);
  assert.equal(lookups, 1);
  clock.t += 1_000;
  await getChains(s);
  assert.equal(lookups, 2);
});

test('stats give the time of each stage of a refresh in ms', async (t) => {
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }] });
  t.after(s.close);
  const { stats } = await getChains(s);
  assert.deepEqual(Object.keys(stats.ms), ['groups', 'branches', 'lookup', 'chains', 'deps', 'total']);
  for (const v of Object.values(stats.ms)) assert.ok(Number.isInteger(v) && v >= 0);
  assert.ok(stats.ms.total >= stats.ms.chains);
});

test('a lane refresh during a running full refresh patches the list that the full refresh returns', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let iid = 4812;
  let lookups = 0;
  const s = await start({ watches: [twoWatches[1]], rest: async () => {
    lookups += 1;
    // The full refresh still sees the old pipeline; the lane refresh sees that it is gone.
    if (lookups === 1) { await gate; return [{ iid: 4812 }]; }
    return iid ? [{ iid }] : [];
  } });
  t.after(s.close);
  const full = getChains(s);
  await new Promise((r) => setTimeout(r, 20));
  iid = 0;
  const one = await (await refreshOne(s, 'ok')).json();
  assert.equal(one.entry.empty, true);
  release();
  await full;
  // The next request inside the cache time gets the patched list and asks GitLab nothing.
  const after = await getChains(s);
  assert.equal(after.entries[0].empty, true);
  assert.equal(lookups, 2);
});

test('an older refresh that ends after a newer one does not overwrite the lane state', async (t) => {
  const list = [...standardChain(), pipeline({ project: 'group/backend', iid: 4813, stages: ['s'], jobs: [] })];
  let release;
  const gate = new Promise((r) => { release = r; });
  let fail = false;
  const s = await start({
    watches: [{ id: 'w', project: 'group/backend', ref: { type: 'branch', name: 'main' } }],
    pipelines: list,
    rest: async (p, q) => {
      if (fail) throw new GitlabError('GitLab responded 502', 502);
      if (q.ref === 'main') { await gate; return [{ iid: 4812 }]; }
      return [{ iid: 4813 }];
    },
    options: { cacheMs: 0 },
  });
  t.after(s.close);
  const old = getChains(s);
  await new Promise((r) => setTimeout(r, 20));
  await patchRef(s, 'w', { type: 'branch', name: 'develop' });
  assert.equal((await (await fetch(`${s.base}/api/chains?fresh=1`)).json()).entries[0].chain.iid, '4813');
  release();
  await old;
  fail = true;
  // The lane fails now and falls back to its last chain: that must be develop's, from the newer refresh.
  const [entry] = (await getChains(s)).entries;
  assert.equal(entry.stale, true);
  assert.equal(entry.chain.iid, '4813');
});

// Clone dependencies: deploy projects clone `top/conf` at the start of their deploy job.
const CLONE = { variable: 'ORIGIN_CLONE_URL', branchFrom: ['CI_COMMIT_TAG', 'RELEASE_REVISION'], jobPattern: /deploy/i };
const STARTED = '2026-12-11T10:00:00Z';

function deployPipelines(projects) {
  return projects.map((project, i) => pipeline({
    project, iid: 100 + i, ref: 'v2', tag: true, stages: ['deploy'],
    jobs: [job('deploy', 'deploy', 'SUCCESS', { startedAt: STARTED })],
  }));
}

// REST of the deploy projects: the start pipeline, the variable on each project, the commits of top/conf.
function deployRest(projects, paths = []) {
  return (path, query) => {
    paths.push(path);
    const m = path.match(/^\/projects\/([^/]+)\/pipelines$/);
    if (m) return [{ iid: 100 + projects.indexOf(decodeURIComponent(m[1])) }];
    if (/\/projects\/[^/]+\/variables\/ORIGIN_CLONE_URL$/.test(path)) return { key: 'ORIGIN_CLONE_URL', value: 'gitlab.com/top/conf.git' };
    if (path === '/projects/top%2Fconf/events') {
      return [{ created_at: '2026-12-11T09:00:00Z', push_data: { ref: 'v2', ref_type: 'branch', commit_to: 'c0ffee00c0ffee00', action: 'pushed' } }];
    }
    throw new GitlabNotFoundError();
  };
}

const deployWatches = (projects) => projects.map((project, i) => ({ id: `d${i}`, project, ref: { type: 'tag', name: 'v2' } }));

test('a deploy lane gets uses on its node, and stats.ms has deps', async (t) => {
  const projects = ['top/app'];
  const s = await start({
    watches: deployWatches(projects), pipelines: deployPipelines(projects), rest: deployRest(projects), clone: CLONE,
    heads: () => 'newer000', shaPipeline: () => ({ iid: 9, status: 'SUCCESS' }),
  });
  t.after(s.close);
  const body = await getChains(s);
  assert.deepEqual(body.entries[0].chain.uses, [{
    project: 'top/conf', branch: 'v2', refType: 'branch', sha: 'c0ffee00c0ffee00', exact: true,
    pushedAt: '2026-12-11T09:00:00Z', nearPushAt: null, committedAt: null,
    commitUrl: 'https://gitlab.com/top/conf/-/commit/c0ffee00c0ffee00',
    pipeline: { iid: '9', status: 'success', webUrl: 'https://gitlab.com/top/conf/-/pipelines/9' },
    changedAfter: true, checkError: null, problem: null,
  }]);
  assert.ok(Number.isInteger(body.stats.ms.deps));
});

test('without a clone job pattern clone dependencies are off', async (t) => {
  const projects = ['top/app'];
  const paths = [];
  const s = await start({
    watches: deployWatches(projects), pipelines: deployPipelines(projects), rest: deployRest(projects, paths),
    clone: { ...CLONE, jobPattern: null },
  });
  t.after(s.close);
  const body = await getChains(s);
  assert.equal(body.entries[0].error ?? null, null);
  assert.equal(body.entries[0].chain.uses, undefined);
  assert.equal(paths.filter((p) => p.includes('/variables')).length, 0);
});

test('without CLONE_URL_VARIABLE no variable is read', async (t) => {
  const projects = ['top/app'];
  const paths = [];
  const s = await start({ watches: deployWatches(projects), pipelines: deployPipelines(projects), rest: deployRest(projects, paths) });
  t.after(s.close);
  const body = await getChains(s);
  assert.equal(body.entries[0].chain.uses, undefined);
  assert.equal(paths.filter((p) => p.includes('/variables')).length, 0);
});

test('30 deploy lanes read at most 20 variables in one refresh, and the rest resolve in the next', async (t) => {
  const projects = Array.from({ length: 30 }, (_, i) => `t${i}/app`);
  const paths = [];
  const s = await start({
    watches: deployWatches(projects), pipelines: deployPipelines(projects), rest: deployRest(projects, paths), clone: CLONE,
    heads: () => 'c0ffee00c0ffee00', options: { cacheMs: 0 },
  });
  t.after(s.close);
  const variableReads = () => paths.filter((p) => p.includes('/variables/')).length;
  const first = await getChains(s);
  assert.ok(variableReads() <= 20, `${variableReads()} variable reads`);
  const problems = first.entries.map((e) => e.chain.uses[0].problem);
  assert.equal(problems.filter((p) => p === null).length, 20);
  assert.equal(problems.filter((p) => p === 'variable pending').length, 10);
  const before = variableReads();
  const second = await getChains(s);
  assert.ok(variableReads() - before <= 20);
  assert.ok(second.entries.every((e) => e.chain.uses[0].problem === null && e.chain.uses[0].sha === 'c0ffee00c0ffee00'));
});

test('a lane refresh resolves a variable that waited for the read budget of the full refresh', async (t) => {
  const projects = Array.from({ length: 21 }, (_, i) => `t${i}/app`);
  const s = await start({
    watches: deployWatches(projects), pipelines: deployPipelines(projects), rest: deployRest(projects), clone: CLONE,
    heads: () => 'c0ffee00c0ffee00',
  });
  t.after(s.close);
  const first = await getChains(s);
  const waiting = first.entries.find((e) => e.chain.uses[0].problem === 'variable pending');
  assert.ok(waiting, 'no lane waits for the budget');
  const { entry } = await (await refreshOne(s, waiting.watch.id)).json();
  assert.equal(entry.chain.uses[0].problem, null);
  assert.equal(entry.chain.uses[0].sha, 'c0ffee00c0ffee00');
});

test('a 429 in another lane keeps the uses of a rebuilt deploy lane, from the caches', async (t) => {
  const projects = ['top/app'];
  let limited = false;
  const paths = [];
  const s = await start({
    watches: [...deployWatches(projects), { id: 'other', project: 'other/x', ref: { type: 'latest-tag' } }],
    pipelines: deployPipelines(projects), rest: deployRest(projects, paths), clone: CLONE, heads: () => 'c0ffee00c0ffee00',
    restPage: (path) => {
      if (path.startsWith('/projects/other%2Fx/events') && limited) {
        throw Object.assign(new GitlabError('GitLab responded 429', 429), { retryAfterSec: 60 });
      }
      return { data: [], nextPage: null };
    },
    options: { cacheMs: 0 },
  });
  t.after(s.close);
  await getChains(s);
  limited = true;
  const before = paths.length;
  const body = await (await fetch(`${s.base}/api/chains?fresh=1`)).json();
  assert.ok(body.rateLimitedUntil, 'the 429 started the pause');
  const deploy = body.entries.find((e) => e.watch.id === 'd0');
  assert.equal(deploy.chain.uses[0].sha, 'c0ffee00c0ffee00');
  assert.equal(paths.slice(before).filter((p) => p.includes('/variables') || p.includes('/events')).length, 0);
});

test('near the rate limit the deps stage reads no new variable or commit', async (t) => {
  const projects = ['top/app'];
  const paths = [];
  const s = await start({
    watches: deployWatches(projects), pipelines: deployPipelines(projects), rest: deployRest(projects, paths), clone: CLONE,
    rateLimit: { remaining: 5, resetAt: Date.now() + 60_000 },
  });
  t.after(s.close);
  const body = await getChains(s);
  assert.equal(paths.filter((p) => p.includes('/variables/') || p.includes('/events')).length, 0);
  assert.equal(body.entries[0].chain.uses[0].problem, 'variable pending');
});

test('the pipeline of the cloned commit becomes a clone child of the deploy node, once', async (t) => {
  const projects = ['top/app'];
  const conf = pipeline({ project: 'top/conf', iid: 9, ref: 'v2', stages: ['validate'], jobs: [job('validate', 'validate', 'SUCCESS')] });
  const s = await start({
    watches: deployWatches(projects), pipelines: [...deployPipelines(projects), conf], rest: deployRest(projects), clone: CLONE,
    heads: () => 'c0ffee00c0ffee00', shaPipeline: () => ({ iid: 9, status: 'SUCCESS' }), options: { cacheMs: 0 },
  });
  t.after(s.close);
  await getChains(s);
  const body = await getChains(s);
  const deploy = body.entries[0].chain;
  assert.deepEqual(deploy.children.map((c) => [c.project, c.iid, c.viaClone, c.useIndex]), [['top/conf', '9', true, 0]]);
  assert.deepEqual(deploy.children[0].stages.map((st) => st.name), ['validate']);
  // What git clone took goes with the node: its own pipeline may have run on another ref.
  assert.deepEqual(
    [deploy.children[0].cloned.branch, deploy.children[0].cloned.sha, deploy.children[0].cloned.changedAfter],
    ['v2', 'c0ffee00c0ffee00', false]);
});

test('a finished clone child of a reused chain costs no query for 5 min', async (t) => {
  const projects = ['top/app'];
  const conf = pipeline({ project: 'top/conf', iid: 9, ref: 'v2', stages: ['validate'], jobs: [job('validate', 'validate', 'SUCCESS')] });
  const s = await start({
    watches: deployWatches(projects), pipelines: [...deployPipelines(projects), conf], rest: deployRest(projects), clone: CLONE,
    heads: () => 'c0ffee00c0ffee00', shaPipeline: () => ({ iid: 9, status: 'SUCCESS' }), options: { cacheMs: 0 },
  });
  t.after(s.close);
  await getChains(s);
  const second = await getChains(s);
  assert.equal(second.entries[0].chain.children[0].project, 'top/conf');
  assert.equal(second.stats.gitlabRequests, 1, 'only the start lookup');
});

// Log lines of one app, at debug level.
function logLines() {
  const lines = [];
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l) });
  const count = (re) => lines.filter((l) => re.test(l)).length;
  return { lines, log, count };
}
const rateLimited = (sec) => {
  const e = new GitlabError('GitLab responded 429', 429);
  e.retryAfterSec = sec;
  return e;
};

test('log: refresh writes one info line with counts', async (t) => {
  const L = logLines();
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], options: { log: L.log } });
  t.after(s.close);
  await getChains(s);
  assert.equal(L.count(/ INFO  refresh gen=1 fresh=false lanes=1 errors=0 stale=0 requests=\d+ ms=\d+ /), 1, L.lines.join(''));
});

test('log: a cached answer writes no refresh line', async (t) => {
  const L = logLines();
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], options: { log: L.log, cacheMs: 60_000 } });
  t.after(s.close);
  await getChains(s);
  await getChains(s);
  assert.equal(L.count(/ INFO  refresh /), 1);
});

test('log: a lane refresh writes a line', async (t) => {
  const L = logLines();
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], options: { log: L.log } });
  t.after(s.close);
  await refreshOne(s, 'ok');
  assert.equal(L.count(/ INFO  lane refresh lane=ok requests=\d+ ms=\d+\n/), 1, L.lines.join(''));
});

test('log: the same lane error twice writes one line', async (t) => {
  const L = logLines();
  const s = await start({
    watches: [twoWatches[1]], rest: () => { throw new GitlabNotFoundError('Not found in GitLab (404)'); },
    options: { log: L.log, cacheMs: 0 },
  });
  t.after(s.close);
  await Promise.all([getChains(s), getChains(s), refreshOne(s, 'ok')]);
  await getChains(s);
  assert.equal(L.count(/ WARN  lane error lane=ok project=group\/backend err="Project group\/backend is not found or not visible to the token" stale=false\n/), 1, L.lines.join(''));
});

test('log: lane ok after an error', async (t) => {
  const L = logLines();
  let fail = true;
  const s = await start({
    watches: [twoWatches[1]],
    rest: () => { if (fail) throw new GitlabNotFoundError(); return [{ iid: 4812 }]; },
    options: { log: L.log, cacheMs: 0 },
  });
  t.after(s.close);
  await getChains(s);
  fail = false;
  await getChains(s);
  await getChains(s);
  assert.equal(L.count(/ WARN  lane error lane=ok /), 1);
  assert.equal(L.count(/ INFO  lane ok lane=ok project=group\/backend\n/), 1, L.lines.join(''));
});

test('log: rate limit pause start and end', async (t) => {
  const L = logLines();
  const clock = { t: Date.parse('2026-12-12T12:00:00Z') };
  let limited = true;
  const s = await start({
    watches: [twoWatches[1]],
    rest: () => { if (limited) throw rateLimited(30); return [{ iid: 4812 }]; },
    options: { log: L.log, cacheMs: 0, now: () => clock.t },
  });
  t.after(s.close);
  await getChains(s);
  assert.equal(L.count(/ WARN  rate limit pause until=2026-12-12T12:00:30.000Z retryAfterSec=30\n/), 1, L.lines.join(''));
  await getChains(s);
  assert.equal(L.count(/rate limit pause over/), 0);
  clock.t += 31_000;
  limited = false;
  await getChains(s);
  await getChains(s);
  assert.equal(L.count(/ INFO  rate limit pause over\n/), 1, L.lines.join(''));
  assert.equal(L.count(/ WARN  rate limit pause /), 1);
});

test('log: a shorter Retry-After inside a pause writes nothing', async (t) => {
  const L = logLines();
  const waits = [60, 10];
  const s = await start({
    watches: [twoWatches[1]], rest: () => { throw rateLimited(waits.shift() ?? 10); },
    options: { log: L.log, cacheMs: 0 },
  });
  t.after(s.close);
  await Promise.all([getChains(s), refreshOne(s, 'ok')]);
  assert.equal(L.count(/ WARN  rate limit pause /), 1, L.lines.join(''));
});

test('log: saving mode transitions', async (t) => {
  const L = logLines();
  const clock = { t: Date.parse('2026-12-12T12:00:00Z') };
  const rateLimit = {};
  const s = await start({
    watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], rateLimit,
    options: { log: L.log, cacheMs: 0, now: () => clock.t },
  });
  t.after(s.close);
  await getChains(s);
  Object.assign(rateLimit, { remaining: 5, resetAt: clock.t + 60_000 });
  await getChains(s);
  await getChains(s);
  assert.equal(L.count(/ WARN  saving requests remaining=5 resetAt=2026-12-12T12:01:00.000Z\n/), 1, L.lines.join(''));
  Object.assign(rateLimit, { remaining: 90 });
  await getChains(s);
  assert.equal(L.count(/ INFO  saving requests over remaining=90\n/), 1, L.lines.join(''));
});

test('log: a rejected token writes one error line', async (t) => {
  const L = logLines();
  const s = await start({ watches: twoWatches, rest: () => { throw new GitlabAuthError(); }, options: { log: L.log, cacheMs: 0 } });
  t.after(s.close);
  await fetch(`${s.base}/api/chains`);
  await fetch(`${s.base}/api/chains`);
  assert.equal(L.count(/ ERROR gitlab rejected the token\n/), 1, L.lines.join(''));
});

test('log: an HTTP 500 writes the error and the stack', async (t) => {
  const L = logLines();
  const s = await start({ raw: '[{ nope', rest: () => [], options: { log: L.log } });
  t.after(s.close);
  await fetch(`${s.base}/api/chains`);
  assert.equal(L.count(/ ERROR http error method=GET path=\/api\/chains status=500 err=.* stack=/), 1, L.lines.join(''));
});

test('log: watches changed on add', async (t) => {
  const L = logLines();
  const s = await start({ rest: () => ({ tag: true, ref: 'v1' }), options: { log: L.log } });
  t.after(s.close);
  const { added: [w] } = await (await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r/-/pipelines/5' })).json();
  assert.equal(L.count(new RegExp(` INFO  watches changed action=add id=${w.id} added=1 skipped=0\\n`)), 1, L.lines.join(''));
});

test('log: a debug line per HTTP request', async (t) => {
  const L = logLines();
  const s = await start({ rest: () => [], options: { log: L.log } });
  t.after(s.close);
  await fetch(`${s.base}/api/watches`);
  assert.equal(L.count(/ DEBUG http method=GET path=\/api\/watches status=200 ms=\d+\n/), 1, L.lines.join(''));
});

test('log: a lane that falls back to old data writes its error once', async (t) => {
  const L = logLines();
  let fail = false;
  const s = await start({
    watches: [twoWatches[1]],
    rest: () => { if (fail) throw new GitlabError('GitLab responded 502', 502); return [{ iid: 4812 }]; },
    options: { log: L.log, cacheMs: 0 },
  });
  t.after(s.close);
  await getChains(s);
  fail = true;
  const { entries } = await getChains(s);
  await getChains(s);
  assert.equal(entries[0].stale, true);
  assert.equal(entries[0].error, null);
  assert.equal('staleError' in JSON.parse(JSON.stringify(entries[0])), false);
  assert.equal(L.count(/ WARN  lane error lane=ok project=group\/backend err=.*502.* stale=true\n/), 1, L.lines.join(''));
  fail = false;
  await getChains(s);
  assert.equal(L.count(/ INFO  lane ok lane=ok /), 1);
});

test('log: an older refresh that ends later writes no lane state', async (t) => {
  const L = logLines();
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const s = await start({
    watches: [twoWatches[1]],
    rest: async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        throw new GitlabNotFoundError();
      }
      return [{ iid: 4812 }];
    },
    options: { log: L.log, cacheMs: 0 },
  });
  t.after(s.close);
  const older = getChains(s);
  while (calls < 1) await new Promise((r) => setImmediate(r));
  await (await fetch(`${s.base}/api/chains?fresh=1`)).json();
  release();
  await older;
  assert.equal(L.count(/ lane error /), 0, L.lines.join(''));
});

test('log: 429s a few ms apart write one pause line', async (t) => {
  const L = logLines();
  const clock = { t: Date.parse('2026-12-12T12:00:00Z') };
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const s = await start({
    watches: [twoWatches[1]],
    rest: async () => {
      calls += 1;
      await gate;
      throw rateLimited(30);
    },
    // Each reading of the clock is 1 ms later, like Date.now() between two catch blocks.
    options: { log: L.log, cacheMs: 0, now: () => ++clock.t },
  });
  t.after(s.close);
  // Two full refreshes whose lookups are both in flight when GitLab answers 429.
  const both = Promise.all([getChains(s), fetch(`${s.base}/api/chains?fresh=1`)]);
  while (calls < 2) await new Promise((r) => setImmediate(r));
  release();
  await both;
  assert.equal(calls, 2);
  assert.equal(L.count(/ WARN  rate limit pause /), 1, L.lines.join(''));
});

test('log: a refresh without GitLab calls keeps the rejected token state', async (t) => {
  const L = logLines();
  const s = await start({ watches: [twoWatches[1]], rest: () => { throw new GitlabAuthError(); }, options: { log: L.log, cacheMs: 0 } });
  t.after(s.close);
  await fetch(`${s.base}/api/chains`);
  await writeFile(s.watchesPath, '[]');
  await fetch(`${s.base}/api/chains`);
  await writeFile(s.watchesPath, JSON.stringify([twoWatches[1]]));
  await fetch(`${s.base}/api/chains`);
  assert.equal(L.count(/ ERROR gitlab rejected the token\n/), 1, L.lines.join(''));
});

test('log: a thrown undefined still gives a 500 and a log line', async (t) => {
  const L = logLines();
  const s = await start({ rest: () => { throw undefined; }, options: { log: L.log } });
  t.after(s.close);
  const res = await post(`${s.base}/api/watches`, { url: 'https://gitlab.com/g/r' });
  assert.equal(res.status, 500);
  assert.equal(L.count(/ ERROR http error method=POST path=\/api\/watches status=500 err=undefined\n/), 1, L.lines.join(''));
});

test('GET /api/chains gives the GitLab URL for project links', async (t) => {
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }] });
  t.after(s.close);
  assert.equal((await getChains(s)).gitlabUrl, 'https://gitlab.com');
});

// ---------- startup snapshot ----------

const newGate = () => {
  const gate = {};
  gate.promise = new Promise((r) => { gate.open = r; });
  return gate;
};

// Runs one refresh in an app that writes its snapshot, and returns that snapshot as read at start.
async function snapshotOf({ watches = [twoWatches[1]], clock } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'snap-'));
  const snapshotPath = join(dir, 'snapshot.json');
  const expose = {};
  const s = await start({
    watches, rest: () => [{ iid: 4812 }],
    options: { cacheMs: 0, snapshotPath, expose, ...(clock ? { now: () => clock.t } : {}) },
  });
  await getChains(s);
  await expose.app.snapshotWritten();
  await s.close();
  const read = await readSnapshot(snapshotPath, { gitlabUrl: 'https://gitlab.com' });
  return read.snapshot;
}

test('a snapshot answers the first request at once with snapshotAt', { timeout: 3000 }, async (t) => {
  const snapshot = await snapshotOf();
  const gate = newGate();
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], gate, options: { snapshot } });
  t.after(async () => { gate.open(); await s.close(); });
  const body = await getChains(s);
  assert.equal(body.snapshotAt, snapshot.savedAt);
  assert.equal(body.stats.gitlabRequests, 0);
  assert.equal(body.gitlabUrl, 'https://gitlab.com');
  assert.equal(body.entries[0].chain.project, 'group/backend');
});

test('wait=1 waits for the running refresh and gets no snapshotAt', { timeout: 3000 }, async (t) => {
  const snapshot = await snapshotOf();
  const gate = newGate();
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], gate, options: { snapshot } });
  t.after(s.close);
  await getChains(s);
  const waiting = fetch(`${s.base}/api/chains?wait=1`).then((r) => r.json());
  gate.open();
  const body = await waiting;
  assert.equal(body.snapshotAt, undefined);
  assert.ok(body.stats.gitlabRequests > 0);
});

test('fresh=1 before the first refresh never gets the snapshot', { timeout: 3000 }, async (t) => {
  const snapshot = await snapshotOf();
  const gate = newGate();
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], gate, options: { snapshot } });
  t.after(s.close);
  const waiting = fetch(`${s.base}/api/chains?fresh=1`).then((r) => r.json());
  gate.open();
  assert.equal((await waiting).snapshotAt, undefined);
});

test('after the first refresh a request gets fresh data, and a snapshot lane gone from watches.json is gone', { timeout: 3000 }, async (t) => {
  const snapshot = await snapshotOf({ watches: twoWatches });
  assert.equal(snapshot.result.entries.length, 2);
  const expose = {};
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], options: { snapshot, expose, cacheMs: 0 } });
  t.after(s.close);
  assert.equal((await getChains(s)).entries.length, 2);
  const body = await (await fetch(`${s.base}/api/chains?wait=1`)).json();
  assert.equal(body.snapshotAt, undefined);
  assert.deepEqual(body.entries.map((e) => e.watch.id), ['ok']);
  const next = await getChains(s);
  assert.equal(next.snapshotAt, undefined);
  assert.deepEqual(expose.app.laneStateSize(), { lastGood: 1, checks: 1 });
});

test('a finished chain from the snapshot costs only the lookup on the first refresh', { timeout: 3000 }, async (t) => {
  const clock = { t: Date.parse('2026-12-11T12:00:00Z') };
  const snapshot = await snapshotOf({ clock });
  clock.t += 60_000;
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], options: { snapshot, cacheMs: 0, now: () => clock.t } });
  t.after(s.close);
  const body = await (await fetch(`${s.base}/api/chains?wait=1`)).json();
  assert.equal(body.stats.gitlabRequests, 1);
  assert.equal(body.entries[0].chain.project, 'group/backend');
});

test('an older refresh does not write the snapshot', { timeout: 3000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'snap-'));
  const expose = {};
  const gate = newGate();
  const s = await start({
    watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], gate,
    options: { cacheMs: 0, snapshotPath: join(dir, 'snapshot.json'), expose },
  });
  t.after(s.close);
  const first = fetch(`${s.base}/api/chains?fresh=1`).then((r) => r.json());
  const second = fetch(`${s.base}/api/chains?fresh=1`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 20));
  gate.open();
  await Promise.all([first, second]);
  await expose.app.snapshotWritten();
  assert.equal(expose.app.snapshotWrites(), 1);
});

test('a snapshot write error still answers 200 and logs a warning', { timeout: 3000 }, async (t) => {
  const lines = [];
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l) });
  const expose = {};
  const s = await start({
    watches: [twoWatches[1]], rest: () => [{ iid: 4812 }],
    options: { snapshotPath: '/nonexistent-dir/snapshot.json', log, expose },
  });
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/chains`)).status, 200);
  await expose.app.snapshotWritten();
  assert.ok(lines.some((l) => /WARN +snapshot write failed/.test(l)), lines.join('\n'));
});

test('warm() starts a refresh without a page request, and a later request gets its result', { timeout: 3000 }, async (t) => {
  const lines = [];
  const log = createLogger({ level: 'info', write: (l) => lines.push(l) });
  const s = await start({ watches: [twoWatches[1]], rest: () => [{ iid: 4812 }], options: { log } });
  t.after(s.close);
  s.app.warm();
  for (let i = 0; i < 100 && !lines.some((l) => /INFO +refresh /.test(l)); i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(lines.filter((l) => /INFO +refresh /.test(l)).length, 1);
  await getChains(s);
  assert.equal(lines.filter((l) => /INFO +refresh /.test(l)).length, 1);
});

test('after a restart, rebuilt deploy lanes keep the resolved uses of the snapshot while reads wait', { timeout: 5000 }, async (t) => {
  const projects = Array.from({ length: 30 }, (_, i) => `t${i}/app`);
  const clock = { t: Date.parse('2026-12-11T12:00:00Z') };
  const dir = await mkdtemp(join(tmpdir(), 'snap-'));
  const snapshotPath = join(dir, 'snapshot.json');
  const setup = (options) => start({
    watches: deployWatches(projects), pipelines: deployPipelines(projects), rest: deployRest(projects), clone: CLONE,
    heads: () => 'c0ffee00c0ffee00', options: { cacheMs: 0, now: () => clock.t, ...options },
  });
  const expose = {};
  const a = await setup({ snapshotPath, expose });
  await getChains(a);
  await getChains(a);
  await expose.app.snapshotWritten();
  await a.close();
  const { snapshot } = await readSnapshot(snapshotPath, { gitlabUrl: 'https://gitlab.com' });
  assert.ok(snapshot.result.entries.every((e) => e.chain.uses[0].problem === null));
  // Past FINISHED_RECHECK_MS every chain is rebuilt with new nodes.
  clock.t += 6 * 60_000;
  const b = await setup({ snapshot });
  t.after(b.close);
  const body = await (await fetch(`${b.base}/api/chains?wait=1`)).json();
  const problems = body.entries.map((e) => e.chain.uses?.[0]?.problem);
  assert.deepEqual(problems.filter((p) => p !== null), []);
});

test('a refresh that changes nothing does not write the snapshot again', { timeout: 5000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'snap-'));
  const expose = {};
  const clock = { t: Date.parse('2026-12-11T12:00:00Z') };
  const s = await start({
    watches: [twoWatches[1]], rest: () => [{ iid: 4812 }],
    options: { cacheMs: 0, snapshotPath: join(dir, 'snapshot.json'), expose, now: () => clock.t },
  });
  t.after(s.close);
  await getChains(s);
  clock.t += 1000;
  await getChains(s);
  await expose.app.snapshotWritten();
  assert.equal(expose.app.snapshotWrites(), 1);
});
