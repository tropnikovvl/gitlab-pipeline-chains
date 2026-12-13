import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

test('defaults', () => {
  const { clone, ...rest } = loadConfig({ GITLAB_TOKEN: 't' });
  assert.deepEqual(rest,
    { token: 't', gitlabUrl: 'https://gitlab.com', port: 3000, watchesPath: 'watches.json', snapshotPath: 'snapshot.json', cacheSec: 20, logLevel: 'info' });
  assert.deepEqual(clone.branchFrom, ['CI_COMMIT_TAG', 'RELEASE_REVISION']);
  // Any job name with the word deploy, in any case.
  for (const name of ['deploy', 'Deploy-prod', 'k8s:deploy', 'pre-deploy']) assert.ok(clone.jobPattern.test(name), name);
  assert.ok(!clone.jobPattern.test('build'));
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

test('clone settings: off by default, read from env', () => {
  assert.deepEqual(loadConfig({ GITLAB_TOKEN: 't' }).clone.variable, null);
  const c = loadConfig({ GITLAB_TOKEN: 't', CLONE_URL_VARIABLE: 'ORIGIN_CLONE_URL', CLONE_BRANCH_FROM: 'CI_COMMIT_TAG, RELEASE_REVISION', CLONE_JOB: '^deploy' });
  assert.equal(c.clone.variable, 'ORIGIN_CLONE_URL');
  assert.deepEqual(c.clone.branchFrom, ['CI_COMMIT_TAG', 'RELEASE_REVISION']);
  assert.ok(c.clone.jobPattern.test('Deploy-prod'));
  assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', CLONE_JOB: '(' }), /CLONE_JOB is not a valid regular expression/);
});

test('an empty CLONE_JOB turns the job match off, an unset one keeps deploy', () => {
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', CLONE_JOB: '' }).clone.jobPattern, null);
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', CLONE_JOB: '  ' }).clone.jobPattern, null);
  assert.equal(loadConfig({ GITLAB_TOKEN: 't' }).clone.jobPattern.source, 'deploy');
});

test('LOG_LEVEL picks the level, another value throws', () => {
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', LOG_LEVEL: 'debug' }).logLevel, 'debug');
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', LOG_LEVEL: '' }).logLevel, 'info');
  assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', LOG_LEVEL: 'trace' }), /LOG_LEVEL must be one of error, warn, info, debug/);
});

test('SNAPSHOT_PATH sets snapshotPath, default snapshot.json', () => {
  assert.equal(loadConfig({ GITLAB_TOKEN: 't' }).snapshotPath, 'snapshot.json');
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', SNAPSHOT_PATH: '/tmp/s.json' }).snapshotPath, '/tmp/s.json');
});
