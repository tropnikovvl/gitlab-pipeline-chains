// Runs the real app (src/app.js, public/) against a fake GitLab with fixed data, on a random port.
//
// Fake data:
//   group "top"
//     top/app                 success, runs for the tag v2, its job `deploy` clones top/conf
//                             (ORIGIN_CLONE_URL on the group top); the branch v2 of top/conf moved on since
//     top/e2e/backend         failed, triggers top/e2e/deploy
//     top/e2e/deploy          failed
//     top/e2e/inner/web       running, started 90 s ago
//     top/refs/gateway        success, triggers top/refs/orders
//     top/refs/orders         success, its job `deploy` has no branch to clone ("branch unknown")
//   solo/app (standalone)     branches main and develop, tags v1 and v2 (v2 is the newest)

import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/app.js';
import { GitlabAuthError, GitlabNotFoundError } from '../../src/gitlab-client.js';
import { pipeline, job, link, fakeGraphqlClient } from '../../test/fixtures/pipelines.js';

const PUBLIC = fileURLToPath(new URL('../../public/', import.meta.url));

const GROUP_PROJECTS = ['top/app', 'top/e2e/backend', 'top/e2e/deploy', 'top/e2e/inner/web', 'top/refs/gateway', 'top/refs/orders'];

// iid of the latest pipeline for each project and ref.
const LATEST = {
  'top/app': { main: 1 },
  'top/e2e/backend': { main: 2 },
  'top/e2e/deploy': { main: 3 },
  'top/e2e/inner/web': { main: 4 },
  'top/refs/gateway': { main: 5 },
  'top/refs/orders': { main: 6 },
  'solo/app': { main: 10, develop: 11, v1: 12, v2: 13 },
  'solo/release': { main: 20 },
};

// The commit of top/conf that top/app cloned, and the newer head of the branch v2.
export const CONF_CLONED = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00';
const CONF_HEAD = 'beef0000beef0000beef0000beef0000beef0000';

const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

function withTimes(p, { started = 10, finished = 9 } = {}) {
  return { ...p, startedAt: minutesAgo(started), finishedAt: finished === null ? null : minutesAgo(finished), createdAt: minutesAgo(started) };
}

function simple(project, iid, status = 'SUCCESS', extra = {}, times = {}) {
  return withTimes(pipeline({ project, iid, status, stages: ['build'], jobs: [job('build', 'build', status)], ...extra }), times);
}

function pipelines() {
  return [
    withTimes(pipeline({
      project: 'top/app', iid: 1, ref: 'v2', tag: true, stages: ['build', 'deploy'],
      jobs: [job('build', 'build', 'SUCCESS'), job('deploy', 'deploy', 'SUCCESS', { startedAt: minutesAgo(29.5) })],
    }), { started: 30, finished: 29 }),
    withTimes(pipeline({
      project: 'top/e2e/backend', iid: 2, status: 'FAILED', stages: ['build', 'deploy'],
      jobs: [job('compile', 'build', 'SUCCESS'), job('trigger-deploy', 'deploy', 'FAILED', { bridge: true, downstream: link('top/e2e/deploy', 3) })],
    }), { started: 5, finished: 3 }),
    simple('top/e2e/deploy', 3, 'FAILED', { source: 'pipeline', upstream: link('top/e2e/backend', 2) }, { started: 4, finished: 3 }),
    simple('top/e2e/inner/web', 4, 'RUNNING', {}, { started: 1.5, finished: null }),
    withTimes(pipeline({
      project: 'top/refs/gateway', iid: 5, stages: ['build', 'deploy'],
      // notify passed but has no downstream: a no-access stub with a long text.
      jobs: [
        job('build', 'build', 'SUCCESS'),
        job('orders', 'deploy', 'SUCCESS', { bridge: true, downstream: link('top/refs/orders', 6) }),
        job('notify', 'deploy', 'SUCCESS', { bridge: true }),
      ],
    }), { started: 60, finished: 58 }),
    // The pipeline of the commit that top/app cloned: drawn as a clone child of top/app.
    // It ran on main for the same commit, so the node must show the cloned ref v2, not main.
    withTimes(pipeline({ project: 'top/conf', iid: 70, ref: 'main', stages: ['validate'], jobs: [job('validate', 'validate', 'SUCCESS')] }), { started: 61, finished: 60 }),
    // A deploy on a branch without RELEASE_REVISION: the clone line says "branch unknown".
    withTimes(pipeline({
      project: 'top/refs/orders', iid: 6, source: 'pipeline', upstream: link('top/refs/gateway', 5), stages: ['deploy'],
      jobs: [job('deploy', 'deploy', 'SUCCESS', { startedAt: minutesAgo(58.5) })],
    }), { started: 59, finished: 58 }),
    simple('solo/app', 10, 'SUCCESS', { ref: 'main' }, { started: 20, finished: 19 }),
    simple('solo/app', 11, 'SUCCESS', { ref: 'develop' }, { started: 15, finished: 14 }),
    simple('solo/app', 12, 'SUCCESS', { ref: 'v1' }, { started: 50, finished: 49 }),
    simple('solo/app', 13, 'SUCCESS', { ref: 'v2' }, { started: 40, finished: 39 }),
    // A deploy that passed and a rollback that waits: GitLab gives the pipeline the status `manual`.
    withTimes(pipeline({
      project: 'solo/release', iid: 20, status: 'MANUAL', stages: ['deploy', 'rollback'],
      jobs: [job('deploy', 'deploy', 'SUCCESS'), job('rollback', 'rollback', 'MANUAL', { allowFailure: false })],
    }), { started: 12, finished: 11 }),
  ];
}

export const INITIAL_WATCHES = [
  { id: 'grp', group: 'top' },
  { id: 'solo', project: 'solo/app', ref: { type: 'branch', name: 'main' } },
];

// snapshot: a startup snapshot for the app. hold: a promise that every GitLab call waits for.
export async function startFixtureServer({ watches = INITIAL_WATCHES, snapshot = null, hold = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chains-ui-data-'));
  const watchesPath = join(dir, 'watches.json');
  await writeFile(watchesPath, JSON.stringify(watches));

  // Tests change these to slow GitLab down or to make it reject the token.
  const control = { delayMs: 0, authFail: false };
  const latest = (project, ref) => {
    if (!LATEST[project]) throw new GitlabNotFoundError();
    return LATEST[project][ref.name] ?? null;
  };
  // top/refs/orders has no branch with a recent pipeline, so its active-branches header has no lanes.
  const branches = (project) => {
    if (project === 'top/refs/orders') return [];
    return LATEST[project] ? Object.keys(LATEST[project]).filter((r) => !r.startsWith('v')) : null;
  };
  const gql = fakeGraphqlClient(pipelines(), {
    latest,
    branches,
    heads: (project, branch) => (project === 'top/conf' && branch === 'v2' ? CONF_HEAD : null),
    shaPipeline: (project, sha) => (project === 'top/conf' && sha === CONF_CLONED ? { iid: 70, status: 'SUCCESS' } : null),
  });
  const pause = () => new Promise((r) => setTimeout(r, control.delayMs));
  let requests = 0;
  const guard = async () => {
    requests += 1;
    await pause();
    if (hold) await hold;
    if (control.authFail) throw new GitlabAuthError();
  };

  const client = {
    stats: () => ({ requests, remaining: null, resetAt: null }),
    async graphql(query, vars) {
      await guard();
      return gql.graphql(query, vars);
    },
    async graphqlPartial(query, vars) {
      await guard();
      return gql.graphqlPartial(query, vars);
    },
    async rest(path, query = {}) {
      await guard();
      if (path === '/groups/top') return { id: 1, full_path: 'top' };
      if (path === '/groups/top/variables/ORIGIN_CLONE_URL') return { key: 'ORIGIN_CLONE_URL', value: 'gitlab.com/top/conf.git' };
      if (path === '/projects/top%2Fconf/events') {
        return [{ created_at: minutesAgo(60), push_data: { ref: 'v2', ref_type: 'branch', commit_to: CONF_CLONED, action: 'pushed' } }];
      }
      const m = path.match(/^\/projects\/([^/]+)(\/.*)?$/);
      if (!m) throw new GitlabNotFoundError();
      const project = decodeURIComponent(m[1]);
      const rest = m[2] ?? '';
      const latest = LATEST[project];
      if (!latest) throw new GitlabNotFoundError();
      if (rest === '') return { path_with_namespace: project, default_branch: 'main' };
      const single = rest.match(/^\/pipelines\/(\d+)$/);
      if (single) {
        const ref = Object.keys(latest).find((r) => String(latest[r]) === single[1]);
        if (!ref) throw new GitlabNotFoundError();
        return { id: Number(single[1]), ref, tag: ref.startsWith('v') };
      }
      // Like GitLab, `search` ignores case; `^term` matches the start of a name and `term$` its end.
      const found = (name) => {
        if (!query.search) return true;
        const term = query.search.toLowerCase();
        const n = name.toLowerCase();
        if (term.startsWith('^')) return n.startsWith(term.slice(1));
        if (term.endsWith('$')) return n.endsWith(term.slice(0, -1));
        return n.includes(term);
      };
      if (rest === '/repository/branches') {
        return Object.keys(latest).filter((r) => !r.startsWith('v') && found(r)).map((name) => ({ name, default: name === 'main' }));
      }
      if (rest === '/repository/tags') return Object.keys(latest).filter((r) => r.startsWith('v') && found(r)).reverse().map((name) => ({ name }));
      throw new GitlabNotFoundError();
    },
    async restPage(path) {
      await guard();
      if (path === '/groups/1/projects') {
        return { data: GROUP_PROJECTS.map((p) => ({ path_with_namespace: p, default_branch: 'main' })), nextPage: null };
      }
      if (path === `/projects/${encodeURIComponent('solo/app')}/events`) {
        return { data: [
          { push_data: { ref_type: 'tag', ref: 'v2', action: 'created' } },
          { push_data: { ref_type: 'tag', ref: 'v1', action: 'created' } },
        ], nextPage: null };
      }
      return { data: [], nextPage: null };
    },
  };

  const clone = { variable: 'ORIGIN_CLONE_URL', branchFrom: ['CI_COMMIT_TAG', 'RELEASE_REVISION'], jobPattern: /^deploy$/i };
  const config = { token: 't', gitlabUrl: 'https://gitlab.com', port: 0, watchesPath, clone };
  const snapshotPath = join(dir, 'snapshot.json');
  const expose = {};
  const server = http.createServer(createApp({ config, client, publicDir: PUBLIC, cacheMs: 0, snapshot, snapshotPath, expose }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${server.address().port}/`;

  return {
    url,
    control,
    readWatches: async () => JSON.parse(await readFile(watchesPath, 'utf8')),
    snapshotPath,
    snapshotWritten: () => expose.app.snapshotWritten(),
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      // A refresh that still runs can write its snapshot while the folder is removed: rm tries again.
      await expose.app.snapshotWritten();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}
