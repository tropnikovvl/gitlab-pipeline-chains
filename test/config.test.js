import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

test('defaults', () => {
  assert.deepEqual(loadConfig({ GITLAB_TOKEN: 't' }),
    { token: 't', gitlabUrl: 'https://gitlab.com', port: 3000, watchesPath: 'watches.json', cacheSec: 20 });
});

test('strips trailing slash and reads PORT', () => {
  const c = loadConfig({ GITLAB_TOKEN: 't', GITLAB_URL: 'https://gl.example.com/', PORT: '4000' });
  assert.equal(c.gitlabUrl, 'https://gl.example.com');
  assert.equal(c.port, 4000);
});

test('missing token throws', () => {
  assert.throws(() => loadConfig({}), /GITLAB_TOKEN is not set/);
});

test('CACHE_SEC sets how long a refresh result is kept, 0 turns the cache off', () => {
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', CACHE_SEC: '45' }).cacheSec, 45);
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', CACHE_SEC: '0' }).cacheSec, 0);
  assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', CACHE_SEC: 'soon' }), /CACHE_SEC must be a number of seconds/);
  assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', CACHE_SEC: '-1' }), /CACHE_SEC must be a number of seconds/);
});
