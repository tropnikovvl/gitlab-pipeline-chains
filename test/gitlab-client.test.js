import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGitlabClient, projectId,
  GitlabAuthError, GitlabNotFoundError, GitlabError, GitlabComplexityError,
} from '../src/gitlab-client.js';
import { createLogger } from '../src/log.js';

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

test('stats counts every REST and GraphQL call', async () => {
  const f = fakeFetch(() => ({ body: { data: {} } }));
  const c = make(f);
  assert.equal(c.stats().requests, 0);
  await c.rest('/a');
  await c.restPage('/b');
  await c.graphql('q', {});
  assert.equal(c.stats().requests, 3);
});

test('stats keeps the last RateLimit headers', async () => {
  const f = fakeFetch([{ body: [], headers: { 'ratelimit-remaining': '42', 'ratelimit-reset': '1797015600' } }]);
  const c = make(f);
  assert.deepEqual(c.stats(), { requests: 0, remaining: null, resetAt: null });
  await c.rest('/x');
  assert.deepEqual(c.stats(), { requests: 1, remaining: 42, resetAt: 1797015600000 });
});

test('graphqlPartial returns the data of good aliases with the errors of bad ones', async () => {
  const f = fakeFetch([{ body: { data: { a: null, b: { id: 2 } }, errors: [{ message: 'boom', path: ['a'] }] } }]);
  const out = await make(f).graphqlPartial('q', {});
  assert.deepEqual(out, { data: { a: null, b: { id: 2 } }, errors: [{ message: 'boom', path: ['a'] }] });
});

test('graphqlPartial throws GitlabComplexityError on a complexity error, GitlabError without data', async () => {
  const complex = fakeFetch([{ body: { errors: [{ message: 'Query has complexity of 300, which exceeds max complexity of 250' }] } }]);
  await assert.rejects(make(complex).graphqlPartial('q', {}), GitlabComplexityError);
  const broken = fakeFetch([{ body: { errors: [{ message: 'syntax error' }] } }]);
  await assert.rejects(make(broken).graphqlPartial('q', {}), (e) => e instanceof GitlabError && /syntax error/.test(e.message));
});

test('debug line for each call, no token in it', async () => {
  const lines = [];
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l) });
  const f = fakeFetch([{ body: [], headers: { 'ratelimit-remaining': '42' } }]);
  const c = createGitlabClient({ baseUrl: 'https://gitlab.com', token: 'secret-t', fetch: f, log });
  await c.rest('/projects/a%2Fb/pipelines', { ref: 'main' });
  assert.equal(lines.length, 1);
  assert.match(lines[0], / DEBUG gitlab method=GET path="\/api\/v4\/projects\/a%2Fb\/pipelines\?ref=main" status=200 ms=\d+ remaining=42\n$/);
  assert.doesNotMatch(lines[0], /secret-t/);
});

test('debug line for an error status too', async () => {
  const lines = [];
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l) });
  const c = createGitlabClient({ baseUrl: 'https://gitlab.com', token: 't', fetch: fakeFetch([{ status: 401 }]), log });
  await assert.rejects(c.rest('/user'), GitlabAuthError);
  assert.match(lines[0], / DEBUG gitlab method=GET path=\/api\/v4\/user status=401 ms=\d+\n$/);
});

test('debug line for a network failure', async () => {
  const lines = [];
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l) });
  const c = createGitlabClient({ baseUrl: 'https://gitlab.com', token: 't', fetch: fakeFetch([new Error('ECONNRESET')]), log });
  await assert.rejects(c.graphql('{ x }'));
  assert.match(lines[0], / DEBUG gitlab failed method=POST path=\/api\/graphql ms=\d+ err=ECONNRESET\n$/);
});
