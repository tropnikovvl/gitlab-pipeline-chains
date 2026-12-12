import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAccess } from '../src/startup-check.js';
import { createLogger } from '../src/log.js';
import { GitlabAuthError, GitlabError, GitlabNotFoundError } from '../src/gitlab-client.js';

const NOW = Date.UTC(2026, 11, 12, 10, 0, 0);
const SELF = { name: 'chains', active: true, scopes: ['read_api'], expires_at: '2027-06-01' };

// answers: { self, user, aliases }. A value that is an Error is thrown.
function setup({ self = SELF, user = { username: 'zxc' }, aliases = null, watches = [] } = {}) {
  const lines = [];
  const calls = [];
  const answer = (v) => {
    if (v instanceof Error) throw v;
    return v;
  };
  const client = {
    async rest(path) {
      calls.push(path);
      if (path === '/personal_access_tokens/self') return answer(self);
      if (path === '/user') return answer(user);
      throw new Error(`unexpected ${path}`);
    },
    async graphqlPartial(query, variables) {
      calls.push({ query, variables });
      if (aliases instanceof Error) throw aliases;
      const data = {};
      for (const key of Object.keys(variables)) data[key] = aliases && variables[key] in aliases ? aliases[variables[key]] : { id: `gid://${variables[key]}` };
      return { data, errors: [] };
    },
  };
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l), now: () => NOW });
  const run = () => checkAccess({ client, watches, log, now: () => NOW, gitlabUrl: 'https://gitlab.com' });
  return { run, lines, calls, has: (re) => lines.some((l) => re.test(l)) };
}

const project = (id, path) => ({ id, project: path, ref: { type: 'branch', name: 'main' } });
const group = (id, path) => ({ id, group: path, ref: { type: 'latest-tag' } });

test('401 on the token is fatal', async () => {
  const s = setup({ self: new GitlabAuthError() });
  const { fatal } = await s.run();
  assert.match(fatal, /rejected the token \(401\)/);
  assert.ok(!s.calls.includes('/user'));
});

test('inactive token is fatal', async () => {
  const s = setup({ self: { ...SELF, active: false } });
  assert.equal((await s.run()).fatal, 'the token is not active');
});

test('token without read_api is fatal and lists its scopes', async () => {
  const s = setup({ self: { ...SELF, scopes: ['read_user'] } });
  assert.equal((await s.run()).fatal, 'the token needs the read_api scope, it has: read_user');
});

test('api scope is enough', async () => {
  const s = setup({ self: { ...SELF, scopes: ['api'] } });
  assert.equal((await s.run()).fatal, null);
});

test('expiry within 7 days warns', async () => {
  const s = setup({ self: { ...SELF, expires_at: '2026-12-15' } });
  await s.run();
  assert.ok(s.has(/ WARN  token expires soon expires=2026-12-15 days=3\n/), s.lines.join(''));
});

test('self endpoint 404 warns and goes on', async () => {
  const s = setup({ self: new GitlabNotFoundError() });
  assert.equal((await s.run()).fatal, null);
  assert.ok(s.has(/ WARN  token scopes unknown/));
  assert.ok(s.calls.includes('/user'));
});

test('401 on /user is fatal', async () => {
  const s = setup({ self: new GitlabNotFoundError(), user: new GitlabAuthError() });
  assert.match((await s.run()).fatal, /rejected the token \(401\)/);
});

test('gitlab ok line names the user', async () => {
  const s = setup();
  await s.run();
  assert.ok(s.has(/ INFO  gitlab ok user=zxc token=chains scopes=read_api expires=2027-06-01 gitlab=https:\/\/gitlab.com\n/), s.lines.join(''));
});

test('one GraphQL call for all watched paths', async () => {
  const s = setup({ watches: [project('a', 'g/app'), project('b', 'g/app'), project('c', 'g/lib'), group('d', 'top/sub')] });
  await s.run();
  const gql = s.calls.filter((c) => typeof c === 'object');
  assert.equal(gql.length, 1);
  assert.deepEqual(Object.values(gql[0].variables).sort(), ['g/app', 'g/lib', 'top/sub']);
  assert.match(gql[0].query, /group\(fullPath:/);
  assert.match(gql[0].query, /project\(fullPath:/);
});

test('null alias warns watch not readable', async () => {
  const s = setup({ watches: [project('a', 'g/app'), group('d', 'top/sub')], aliases: { 'top/sub': null } });
  assert.equal((await s.run()).fatal, null);
  assert.ok(s.has(/ WARN  watch not readable path=top\/sub kind=group reason="not found or no access"\n/), s.lines.join(''));
  assert.ok(!s.has(/watches ok/));
});

test('all readable writes watches ok', async () => {
  const s = setup({ watches: [project('a', 'g/app'), project('c', 'g/lib'), group('d', 'top/sub')] });
  await s.run();
  assert.ok(s.has(/ INFO  watches ok count=3\n/));
});

test('no watches makes no GraphQL call', async () => {
  const s = setup();
  await s.run();
  assert.equal(s.calls.filter((c) => typeof c === 'object').length, 0);
  assert.ok(s.has(/ INFO  watches ok count=0\n/));
});

test('network error skips the check', async () => {
  const s = setup({ self: new GitlabError('GitLab is unreachable: x', 0) });
  assert.equal((await s.run()).fatal, null);
  assert.ok(s.has(/ WARN  startup check skipped err="GitLab is unreachable: x"/));
});

test('429 skips the check', async () => {
  const s = setup({ user: new GitlabError('GitLab responded 429', 429) });
  assert.equal((await s.run()).fatal, null);
  assert.ok(s.has(/ WARN  startup check skipped/));
});

test('a failed watch query skips the watch part', async () => {
  const s = setup({ watches: [project('a', 'g/app')], aliases: new GitlabError('GitLab responded 502', 502) });
  assert.equal((await s.run()).fatal, null);
  assert.ok(s.has(/ WARN  startup check skipped err="GitLab responded 502"/));
});

test('401 on the watch query is fatal', async () => {
  const s = setup({ watches: [project('a', 'g/app')], aliases: new GitlabAuthError() });
  assert.match((await s.run()).fatal, /rejected the token \(401\)/);
});

test('unreadable watches.json warns', async () => {
  const s = setup();
  const lines = s.lines;
  const { fatal } = await checkAccess({
    client: { rest: async (p) => (p === '/user' ? { username: 'zxc' } : SELF) },
    watches: new Error('Unexpected token'),
    log: createLogger({ level: 'debug', write: (l) => lines.push(l), now: () => NOW }),
    now: () => NOW,
  });
  assert.equal(fatal, null);
  assert.ok(s.has(/ WARN  watches.json unreadable err="Unexpected token"\n/));
});
