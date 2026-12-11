import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitlabUrl } from '../src/gitlab-url.js';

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
