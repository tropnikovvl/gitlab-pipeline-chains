import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGitlabClient, projectId,
  GitlabAuthError, GitlabNotFoundError, GitlabError,
} from '../src/gitlab-client.js';

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    const r = typeof responses === 'function' ? responses(url, init) : responses.shift();
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? null), {
      status: r.status ?? 200,
      headers: { 'content-type': 'application/json', ...(r.headers ?? {}) },
    });
  };
  fn.calls = calls;
  return fn;
}

const make = (fetch) => createGitlabClient({ baseUrl: 'https://gitlab.com', token: 't', fetch });

test('projectId encodes the path', () => {
  assert.equal(projectId('a/b/c'), 'a%2Fb%2Fc');
});

test('rest sends PRIVATE-TOKEN and query', async () => {
  const f = fakeFetch([{ body: [{ iid: 1 }] }]);
  const data = await make(f).rest('/projects/a%2Fb/pipelines', { ref: 'main', per_page: 1 });
  assert.deepEqual(data, [{ iid: 1 }]);
  assert.equal(f.calls[0].url, 'https://gitlab.com/api/v4/projects/a%2Fb/pipelines?ref=main&per_page=1');
  assert.equal(f.calls[0].init.headers['PRIVATE-TOKEN'], 't');
});

test('401 throws GitlabAuthError', async () => {
  await assert.rejects(make(fakeFetch([{ status: 401 }])).rest('/user'), GitlabAuthError);
});

test('404 throws GitlabNotFoundError', async () => {
  await assert.rejects(make(fakeFetch([{ status: 404 }])).rest('/projects/x'), GitlabNotFoundError);
});

test('500 and 429 throw GitlabError with status', async () => {
  for (const status of [500, 429]) {
    await assert.rejects(make(fakeFetch([{ status }])).rest('/x'), (e) => {
      assert.ok(e instanceof GitlabError);
      assert.equal(e.status, status);
      return true;
    });
  }
});

test('fetch rejection becomes GitlabError with status 0 and message', async () => {
  await assert.rejects(make(fakeFetch([new TypeError('fetch failed')])).rest('/x'), (e) => {
    assert.ok(e instanceof GitlabError);
    assert.equal(e.status, 0);
    assert.match(e.message, /fetch failed/);
    return true;
  });
});

test('restPage reads x-next-page header', async () => {
  const f = fakeFetch([
    { body: [1], headers: { 'x-next-page': '3' } },
    { body: [2], headers: { 'x-next-page': '' } },
  ]);
  const c = make(f);
  assert.deepEqual(await c.restPage('/x', { page: 2 }), { data: [1], nextPage: 3 });
  assert.deepEqual(await c.restPage('/x', { page: 3 }), { data: [2], nextPage: null });
});

test('graphql posts to /api/graphql with Bearer and returns data', async () => {
  const f = fakeFetch([{ body: { data: { project: { id: 1 } } } }]);
  const data = await make(f).graphql('query { x }', { a: 1 });
  assert.deepEqual(data, { project: { id: 1 } });
  assert.equal(f.calls[0].url, 'https://gitlab.com/api/graphql');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer t');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { query: 'query { x }', variables: { a: 1 } });
});

test('graphql errors array throws GitlabError with first message', async () => {
  const f = fakeFetch([{ body: { errors: [{ message: 'Field x missing' }] } }]);
  await assert.rejects(make(f).graphql('q', {}), (e) => {
    assert.ok(e instanceof GitlabError);
    assert.match(e.message, /Field x missing/);
    return true;
  });
});

test('error classes inherit GitlabError', () => {
  assert.ok(new GitlabAuthError() instanceof GitlabError);
  assert.ok(new GitlabNotFoundError() instanceof GitlabError);
});

test('request that never answers times out with GitlabError', async () => {
  const hang = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const c = createGitlabClient({ baseUrl: 'https://gitlab.com', token: 't', fetch: hang, timeoutMs: 20 });
  await assert.rejects(c.rest('/x'), (e) => {
    assert.ok(e instanceof GitlabError);
    assert.match(e.message, /unreachable: .*timeout/);
    return true;
  });
});

test('429 carries Retry-After seconds', async () => {
  const f = fakeFetch([{ status: 429, headers: { 'retry-after': '43' } }]);
  await assert.rejects(make(f).rest('/x'), (e) => {
    assert.equal(e.status, 429);
    assert.equal(e.retryAfterSec, 43);
    return true;
  });
});
