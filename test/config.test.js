import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

test('defaults', () => {
  const { clone, ...rest } = loadConfig({ GITLAB_TOKEN: 't' });
  assert.deepEqual(rest,
    { token: 't', gitlabUrl: 'https://gitlab.com', port: 3000, watchesPath: 'watches.json', snapshotPath: 'snapshot.json', cacheSec: 20, logLevel: 'info' });
  assert.deepEqual(clone.branchFrom, ['CI_COMMIT_TAG', 'RELEASE_REVISION']);
  assert.equal(clone.jobPattern, null);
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

test('an unset or blank CLONE_JOB gives no job pattern, a set one matches in any case', () => {
  for (const CLONE_JOB of [undefined, '', '  ']) {
    assert.equal(loadConfig({ GITLAB_TOKEN: 't', CLONE_JOB }).clone.jobPattern, null, String(CLONE_JOB));
  }
  const { jobPattern } = loadConfig({ GITLAB_TOKEN: 't', CLONE_JOB: 'deploy' }).clone;
  for (const name of ['deploy', 'Deploy-prod', 'k8s:deploy', 'pre-deploy']) assert.ok(jobPattern.test(name), name);
  assert.ok(!jobPattern.test('build'));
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

test('a blank value gives the default, also for WATCHES_PATH', () => {
  const c = loadConfig({ GITLAB_TOKEN: 't', WATCHES_PATH: '', SNAPSHOT_PATH: '  ', GITLAB_URL: ' ', PORT: '', CACHE_SEC: ' ', LOG_LEVEL: ' ' });
  assert.equal(c.watchesPath, 'watches.json');
  assert.equal(c.snapshotPath, 'snapshot.json');
  assert.equal(c.gitlabUrl, 'https://gitlab.com');
  assert.equal(c.port, 3000);
  assert.equal(c.cacheSec, 20);
  assert.equal(c.logLevel, 'info');
});

test('values are trimmed', () => {
  const c = loadConfig({ GITLAB_TOKEN: ' t ', WATCHES_PATH: ' w.json ', GITLAB_URL: ' https://gl.example.com/ ', CACHE_SEC: ' 45 ', CLONE_URL_VARIABLE: ' V ', CLONE_JOB: 'deploy' });
  assert.equal(c.token, 't');
  assert.equal(c.watchesPath, 'w.json');
  assert.equal(c.gitlabUrl, 'https://gl.example.com');
  assert.equal(c.cacheSec, 45);
  assert.equal(c.clone.variable, 'V');
});

test('CLONE_BRANCH_FROM: only commas throws, the default is a new array each time', () => {
  assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', CLONE_BRANCH_FROM: ' , ,' }), /CLONE_BRANCH_FROM must list at least one name/);
  const a = loadConfig({ GITLAB_TOKEN: 't' }).clone.branchFrom;
  a.push('X');
  assert.deepEqual(loadConfig({ GITLAB_TOKEN: 't' }).clone.branchFrom, ['CI_COMMIT_TAG', 'RELEASE_REVISION']);
});

test('PORT must be a port number', () => {
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', PORT: ' 4000 ' }).port, 4000);
  for (const PORT of ['abc', '0', '70000', '3000.5', '-1']) {
    assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', PORT }), /PORT must be a port number from 1 to 65535/, PORT);
  }
});

test('GITLAB_URL must be an http or https link, a path stays', () => {
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', GITLAB_URL: 'https://gl.example.com/gitlab//' }).gitlabUrl, 'https://gl.example.com/gitlab');
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', GITLAB_URL: 'http://localhost:8080' }).gitlabUrl, 'http://localhost:8080');
  for (const GITLAB_URL of ['gitlab.com', 'ftp://gl.example.com', 'https://']) {
    assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', GITLAB_URL }), /GITLAB_URL must be an http or https link/, GITLAB_URL);
  }
});

test('CLONE_URL_VARIABLE without CLONE_JOB stops the start', () => {
  for (const CLONE_JOB of [undefined, '', '  ']) {
    assert.throws(() => loadConfig({ GITLAB_TOKEN: 't', CLONE_URL_VARIABLE: 'V', CLONE_JOB }),
      /CLONE_JOB must be set when CLONE_URL_VARIABLE is set/, String(CLONE_JOB));
  }
  assert.equal(loadConfig({ GITLAB_TOKEN: 't', CLONE_JOB: 'deploy' }).clone.variable, null);
});
