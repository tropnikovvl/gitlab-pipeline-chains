import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitlabUrl, parseCloneUrl } from '../src/gitlab-url.js';

const BASE = 'https://gitlab.com';

test('pipeline link in subgroup with suffix and query', () => {
  assert.deepEqual(
    parseGitlabUrl('https://gitlab.com/a/b/c/-/pipelines/12/builds?x=1', BASE),
    { project: 'a/b/c', pipelineId: '12' });
});

test('project link with trailing slash', () => {
  assert.deepEqual(parseGitlabUrl('https://gitlab.com/group/repo/', BASE),
    { project: 'group/repo', pipelineId: null });
});

test('project link with other /-/ page', () => {
  assert.deepEqual(parseGitlabUrl('https://gitlab.com/group/repo/-/tree/main', BASE),
    { project: 'group/repo', pipelineId: null });
});

test('foreign host throws', () => {
  assert.throws(() => parseGitlabUrl('https://github.com/a/b', BASE), /does not point to a project/);
});

test('empty path throws', () => {
  assert.throws(() => parseGitlabUrl('https://gitlab.com/', BASE), /does not point to a project/);
});

test('group link with /groups/ prefix', () => {
  assert.deepEqual(parseGitlabUrl('https://gitlab.com/groups/a/b/-/shared', BASE), { project: 'a/b', pipelineId: null });
});

test('parseCloneUrl turns a clone URL into a project path', () => {
  const base = 'https://gitlab.com';
  assert.equal(parseCloneUrl('gitlab.com/path/to/repo.git', base), 'path/to/repo');
  assert.equal(parseCloneUrl('https://gitlab.com/path/to/repo.git', base), 'path/to/repo');
  assert.equal(parseCloneUrl('https://user:pw@gitlab.com/path/to/repo', base), 'path/to/repo');
  assert.equal(parseCloneUrl('github.com/a/b.git', base), null);
  assert.equal(parseCloneUrl('', base), null);
});

test('parseCloneUrl reads SSH links, CI host variables and a GitLab URL with a path', () => {
  const base = 'https://gitlab.com';
  assert.equal(parseCloneUrl('git@gitlab.com:path/to/repo.git', base), 'path/to/repo');
  assert.equal(parseCloneUrl('ssh://git@gitlab.com:22/path/to/repo.git', base), 'path/to/repo');
  assert.equal(parseCloneUrl('${CI_SERVER_HOST}/path/to/repo.git', base), 'path/to/repo');
  assert.equal(parseCloneUrl('https://gitlab-ci-token:${CI_JOB_TOKEN}@$CI_SERVER_FQDN/path/to/repo.git', base), 'path/to/repo');
  assert.equal(parseCloneUrl('git@github.com:a/b.git', base), null);
  const prefixed = 'https://example.com/gitlab';
  assert.equal(parseCloneUrl('example.com/gitlab/path/to/repo.git', prefixed), 'path/to/repo');
  assert.equal(parseCloneUrl('example.com/other/repo.git', prefixed), null);
});

test('parseCloneUrl reads $CI_SERVER_URL and ${CI_SERVER_PROTOCOL}', () => {
  assert.equal(parseCloneUrl('$CI_SERVER_URL/top/conf.git', 'https://gitlab.com'), 'top/conf');
  assert.equal(parseCloneUrl('${CI_SERVER_URL}/top/conf.git', 'https://example.com/gitlab'), 'top/conf');
  assert.equal(parseCloneUrl('${CI_SERVER_PROTOCOL}://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/top/conf.git', 'https://gitlab.com'), 'top/conf');
});

test('parseCloneUrl reads a user and password without a scheme', () => {
  assert.equal(parseCloneUrl('gitlab-ci-token:${CI_JOB_TOKEN}@gitlab.com/g/configs.git', 'https://gitlab.com'), 'g/configs');
  assert.equal(parseCloneUrl('user:pw@gitlab.com/path/to/repo', 'https://gitlab.com'), 'path/to/repo');
  assert.equal(parseCloneUrl('git@gitlab.com:path/repo.git', 'https://gitlab.com'), 'path/repo');
});
