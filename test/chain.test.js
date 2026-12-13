import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildChain, normalizePipeline, createPipelineSource, chainRefs, loadDetails } from '../src/chain.js';
import { createPipelineCache } from '../src/pipeline-cache.js';
import { GitlabNotFoundError, GitlabError } from '../src/gitlab-client.js';
import { pipeline, job, link, standardChain, fakeGraphqlClient } from './fixtures/pipelines.js';

const BASE = 'https://gitlab.com';

test('builds full tree from a mid-chain pipeline', async () => {
  const c = fakeGraphqlClient(standardChain());
  const { root } = await buildChain(c, { project: 'group/deploy', iid: '991' }, BASE);
  assert.equal(root.project, 'group/backend');
  assert.deepEqual(root.children.map((n) => n.project), ['group/deploy', 'group/docs']);
  const deploy = root.children[0];
  assert.equal(deploy.children[0].kind, 'stub');
  assert.equal(deploy.children[0].reason, 'not-created');
  assert.equal(deploy.children[0].label, 'trigger-notify');
  assert.equal(deploy.children[0].status, 'skipped');
});

test('job.childIndex points at its child', async () => {
  const { root } = await buildChain(fakeGraphqlClient(standardChain()), { project: 'group/backend', iid: '4812' }, BASE);
  const deployStage = root.stages.find((s) => s.name === 'deploy');
  assert.deepEqual(deployStage.jobs.map((j) => [j.name, j.isTrigger, j.childIndex]),
    [['trigger-deploy', true, 0], ['trigger-docs', true, 1]]);
  assert.equal(root.stages[0].jobs[0].childIndex, null);
});

test('statuses are lowercase and webUrl is absolute', async () => {
  const { root } = await buildChain(fakeGraphqlClient(standardChain()), { project: 'group/backend', iid: '4812' }, BASE);
  assert.equal(root.status, 'success');
  assert.equal(root.webUrl, 'https://gitlab.com/group/backend/-/pipelines/4812');
  assert.equal(root.stages[0].jobs[0].webUrl, 'https://gitlab.com/group/backend/-/jobs/compile');
  assert.equal(root.children[0].status, 'failed');
});

test('successful bridge with null downstream -> no-access stub', async () => {
  const c = fakeGraphqlClient([pipeline({
    project: 'g/a', iid: 1, stages: ['s'],
    jobs: [job('trg', 's', 'SUCCESS', { bridge: true })],
  })]);
  const { root } = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(root.children[0].kind, 'stub');
  assert.equal(root.children[0].reason, 'no-access');
  assert.equal(root.children[0].label, 'No access to the triggered pipeline');
});

test('child project null -> no-access stub', async () => {
  const c = fakeGraphqlClient([pipeline({
    project: 'g/a', iid: 1, stages: ['s'],
    jobs: [job('trg', 's', 'SUCCESS', { bridge: true, downstream: link('g/secret', 5) })],
  })]);
  const { root } = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(root.children[0].reason, 'no-access');
  assert.equal(root.stages[0].jobs[0].childIndex, 0);
});

test('root with source=pipeline and null upstream -> upstream-hidden stub wraps root', async () => {
  const c = fakeGraphqlClient([pipeline({ project: 'g/a', iid: 1, source: 'pipeline', stages: ['s'], jobs: [job('j', 's', 'SUCCESS')] })]);
  const { root } = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(root.kind, 'stub');
  assert.equal(root.reason, 'upstream-hidden');
  assert.equal(root.label, 'Upstream pipeline is hidden from the token');
  assert.equal(root.children[0].project, 'g/a');
});

test('source=parent_pipeline with null upstream also wraps root', async () => {
  const c = fakeGraphqlClient([pipeline({ project: 'g/a', iid: 1, source: 'parent_pipeline', stages: ['s'], jobs: [] })]);
  const { root } = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(root.reason, 'upstream-hidden');
});

test('source=trigger sets viaTriggerToken', async () => {
  const c = fakeGraphqlClient([pipeline({ project: 'g/a', iid: 1, source: 'trigger', stages: ['s'], jobs: [] })]);
  const r = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(r.viaTriggerToken, true);
  assert.equal(r.root.project, 'g/a');
});

test('cycle in upstream links stops without hanging', async () => {
  const c = fakeGraphqlClient([
    pipeline({ project: 'g/a', iid: 1, source: 'pipeline', upstream: link('g/b', 2), stages: ['s'], jobs: [] }),
    pipeline({ project: 'g/b', iid: 2, source: 'pipeline', upstream: link('g/a', 1), stages: ['s'], jobs: [] }),
  ]);
  const { root } = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(root.kind, 'pipeline');
  assert.ok(c.queries.length < 10);
});

test('depth over 10 -> depth-limit stub', async () => {
  const list = [];
  for (let i = 0; i < 13; i += 1) {
    list.push(pipeline({
      project: `g/p${i}`, iid: i + 1, stages: ['s'],
      jobs: [job('next', 's', 'SUCCESS', { bridge: true, downstream: link(`g/p${i + 1}`, i + 2) })],
    }));
  }
  const { root } = await buildChain(fakeGraphqlClient(list), { project: 'g/p0', iid: '1' }, BASE);
  let node = root;
  let depth = 0;
  while (node.kind === 'pipeline') {
    node = node.children[0];
    depth += 1;
  }
  assert.equal(depth, 11);
  assert.equal(node.reason, 'depth-limit');
});

test('jobs pagination loads second page', async () => {
  const p = pipeline({ project: 'g/a', iid: 1, stages: ['s'], jobs: [job('first', 's', 'SUCCESS')],
    pages: { c1: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...job('second', 's', 'SUCCESS'), webPath: '/g/a/-/jobs/second' }] } } });
  p.jobs.pageInfo = { hasNextPage: true, endCursor: 'c1' };
  const { root } = await buildChain(fakeGraphqlClient([p]), { project: 'g/a', iid: '1' }, BASE);
  assert.deepEqual(root.stages[0].jobs.map((j) => j.name), ['first', 'second']);
});

test('start pipeline missing -> GitlabNotFoundError', async () => {
  await assert.rejects(buildChain(fakeGraphqlClient([]), { project: 'g/none', iid: '1' }, BASE), GitlabNotFoundError);
});

test('normalizePipeline keeps one job per name and stage (retried duplicates)', () => {
  const raw = pipeline({ project: 'g/a', iid: 1, stages: ['deploy'], jobs: [
    job('trigger-deploy', 'deploy', 'SUCCESS', { bridge: true, downstream: link('g/b', 9) }),
    job('trigger-deploy', 'deploy', 'FAILED', { bridge: true }),
  ] });
  const { node, triggers } = normalizePipeline(raw, BASE);
  assert.equal(node.stages[0].jobs.length, 1);
  assert.equal(node.stages[0].jobs[0].status, 'success');
  assert.equal(triggers.length, 1);
  assert.deepEqual(triggers[0].downstream, { project: 'g/b', iid: '9' });
});

test('normalizePipeline passes allowFailure and scheduledAt of each job', () => {
  const raw = pipeline({ project: 'g/a', iid: 1, stages: ['deploy', 'rollback'], jobs: [
    job('deploy', 'deploy', 'SUCCESS'),
    job('rollback', 'rollback', 'SCHEDULED', { allowFailure: true, scheduledAt: '2026-12-12T14:30:00Z' }),
  ] });
  const { node } = normalizePipeline(raw, BASE);
  const [deploy] = node.stages[0].jobs;
  const [rollback] = node.stages[1].jobs;
  assert.equal(rollback.allowFailure, true);
  assert.equal(rollback.scheduledAt, '2026-12-12T14:30:00Z');
  assert.equal(deploy.allowFailure, null);
  assert.equal(deploy.scheduledAt, null);
});

test('bridge job with null webPath links to its downstream pipeline', async () => {
  const bridge = { ...job('trg', 's', 'SUCCESS', { bridge: true, downstream: link('g/b', 2) }) };
  const raw = pipeline({ project: 'g/a', iid: 1, stages: ['s'], jobs: [bridge] });
  raw.jobs.nodes[0].webPath = null;
  raw.jobs.nodes[0].detailedStatus = { detailsPath: '/g/b/-/pipelines/555' };
  const { node } = normalizePipeline(raw, BASE);
  assert.equal(node.stages[0].jobs[0].webUrl, 'https://gitlab.com/g/b/-/pipelines/555');
});

test('job with no path at all gets webUrl null', () => {
  const raw = pipeline({ project: 'g/a', iid: 1, stages: ['s'], jobs: [job('trg', 's', 'SKIPPED', { bridge: true })] });
  raw.jobs.nodes[0].webPath = null;
  const { node } = normalizePipeline(raw, BASE);
  assert.equal(node.stages[0].jobs[0].webUrl, null);
});

test('upstream link that fails to load -> upstream-hidden stub', async () => {
  const c = fakeGraphqlClient([pipeline({
    project: 'g/a', iid: 1, source: 'pipeline', upstream: link('g/secret', 9), stages: ['s'], jobs: [],
  })]);
  const { root } = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(root.kind, 'stub');
  assert.equal(root.reason, 'upstream-hidden');
  assert.equal(root.children[0].project, 'g/a');
});

test('chains of one refresh share a source: each pipeline loads once, in one batched query', async () => {
  const c = fakeGraphqlClient(standardChain());
  const source = createPipelineSource({ client: c });
  await Promise.all([
    buildChain(c, { project: 'group/backend', iid: '4812' }, BASE, source),
    buildChain(c, { project: 'group/deploy', iid: '991' }, BASE, source),
    buildChain(c, { project: 'group/docs', iid: '207' }, BASE, source),
  ]);
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Details', 3]]);
});

test('child pipelines of one node load in one batched query, order kept', async () => {
  const children = ['c1', 'c2', 'c3'];
  const c = fakeGraphqlClient([
    pipeline({
      project: 'g/root', iid: 1, stages: ['s'],
      jobs: children.map((x, i) => job(`trg-${x}`, 's', 'SUCCESS', { bridge: true, downstream: link(`g/${x}`, i + 2) })),
    }),
    ...children.map((x, i) => pipeline({ project: `g/${x}`, iid: i + 2, source: 'pipeline', upstream: link('g/root', 1), stages: ['s'], jobs: [] })),
  ]);
  const { root } = await buildChain(c, { project: 'g/root', iid: '1' }, BASE);
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Details', 1], ['Details', 3]]);
  assert.deepEqual(root.children.map((n) => n.project), ['g/c1', 'g/c2', 'g/c3']);
  assert.deepEqual(root.stages[0].jobs.map((j) => j.childIndex), [0, 1, 2]);
});

// Builds a chain twice with one cache: the second build knows the pipelines of the first.
async function buildTwice(list, start, change) {
  const c = fakeGraphqlClient(list);
  const cache = createPipelineCache();
  const first = await buildChain(c, start, BASE, createPipelineSource({ client: c, cache }));
  change?.(c);
  c.queries.length = 0;
  const second = await buildChain(c, start, BASE, createPipelineSource({ client: c, cache }), { known: chainRefs(first.root) });
  return { c, first, second };
}

test('a second build of an unchanged chain of 3 costs 1 probe and no detail query', async () => {
  const { c, second } = await buildTwice(standardChain(), { project: 'group/backend', iid: '4812' });
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Probe', 3]]);
  assert.deepEqual(second.root.children.map((n) => n.project), ['group/deploy', 'group/docs']);
});

test('a child with a new updatedAt costs 1 probe and 1 detail query, and shows its new status', async () => {
  const list = standardChain();
  const { c, second } = await buildTwice(list, { project: 'group/backend', iid: '4812' }, () => {
    list[1].status = 'RUNNING';
    list[1].updatedAt = '2026-12-11T11:00:00Z';
  });
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Probe', 3], ['Details', 1]]);
  assert.equal(second.root.children[0].status, 'running');
});

test('a root changed by a new trigger loads again, and its new child is found and loaded', async () => {
  const list = standardChain();
  const { c, second } = await buildTwice(list, { project: 'group/backend', iid: '4812' }, (client) => {
    list[0].jobs.nodes.push(job('trigger-new', 'deploy', 'SUCCESS', { bridge: true, downstream: link('group/new', 5) }));
    list[0].updatedAt = '2026-12-11T11:00:00Z';
    client.add(pipeline({ project: 'group/new', iid: 5, source: 'pipeline', upstream: link('group/backend', 4812), stages: ['s'], jobs: [] }));
  });
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Probe', 3], ['Details', 1], ['Details', 1]]);
  assert.deepEqual(second.root.children.map((n) => n.project), ['group/deploy', 'group/docs', 'group/new']);
});

test('a start pipeline with a known updatedAt needs no probe', async () => {
  const c = fakeGraphqlClient(standardChain());
  const cache = createPipelineCache();
  const start = { project: 'group/backend', iid: '4812', updatedAt: '2026-12-11T10:05:00Z' };
  await buildChain(c, start, BASE, createPipelineSource({ client: c, cache }));
  c.queries.length = 0;
  await buildChain(c, start, BASE, createPipelineSource({ client: c, cache }));
  // Only the two children are probed; the root's updatedAt came with the start.
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Probe', 2]]);
});

test('6 changed pipelines load in 2 detail queries (4 + 2)', async () => {
  const kids = [1, 2, 3, 4, 5, 6];
  const c = fakeGraphqlClient([
    pipeline({ project: 'g/root', iid: 1, stages: ['s'], jobs: kids.map((k) => job(`t${k}`, 's', 'SUCCESS', { bridge: true, downstream: link(`g/k${k}`, 10 + k) })) }),
    ...kids.map((k) => pipeline({ project: `g/k${k}`, iid: 10 + k, source: 'pipeline', upstream: link('g/root', 1), stages: ['s'], jobs: [] })),
  ]);
  const { root } = await buildChain(c, { project: 'g/root', iid: '1' }, BASE);
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Details', 1], ['Details', 4], ['Details', 2]]);
  assert.equal(root.children.length, 6);
});

test('chainRefs lists every pipeline of a chain tree', async () => {
  const { root } = await buildChain(fakeGraphqlClient(standardChain()), { project: 'group/backend', iid: '4812' }, BASE);
  assert.deepEqual(chainRefs(root), [
    { project: 'group/backend', iid: '4812' }, { project: 'group/deploy', iid: '991' }, { project: 'group/docs', iid: '207' },
  ]);
});

test('triggers follow the order of the rendered job rows, so arrows do not cross', () => {
  const raw = pipeline({ project: 'g/a', iid: 1, stages: ['children', 'notify'], jobs: [
    job('notify', 'notify', 'SUCCESS', { bridge: true, downstream: link('g/n', 3) }),
    job('child-b', 'children', 'SUCCESS', { bridge: true, downstream: link('g/a', 5) }),
    job('child-a', 'children', 'SUCCESS', { bridge: true, downstream: link('g/a', 4) }),
  ] });
  const { triggers } = normalizePipeline(raw, BASE);
  assert.deepEqual(triggers.map((t) => t.name), ['child-b', 'child-a', 'notify']);
});

test('nodes and jobs carry start, finish and duration', () => {
  const raw = pipeline({ project: 'g/a', iid: 1, stages: ['s'], jobs: [{ ...job('build', 's', 'SUCCESS'), startedAt: '2026-12-11T10:00:00Z', finishedAt: '2026-12-11T10:01:00Z', duration: 60 }] });
  raw.startedAt = '2026-12-11T09:59:50Z';
  raw.finishedAt = '2026-12-11T10:01:05Z';
  const { node } = normalizePipeline(raw, BASE);
  assert.equal(node.startedAt, '2026-12-11T09:59:50Z');
  assert.equal(node.finishedAt, '2026-12-11T10:01:05Z');
  assert.deepEqual(
    [node.stages[0].jobs[0].startedAt, node.stages[0].jobs[0].finishedAt, node.stages[0].jobs[0].duration],
    ['2026-12-11T10:00:00Z', '2026-12-11T10:01:00Z', 60],
  );
});

test('the pipeline query asks for start, finish, duration and refPath', async () => {
  const { PIPELINE_QUERY } = await import('../src/chain.js');
  // GitLab GraphQL has no `tag` field on Pipeline; refPath is `refs/tags/<name>` for a tag.
  assert.match(PIPELINE_QUERY, /id iid status ref refPath sha createdAt updatedAt startedAt finishedAt path source/);
  assert.match(PIPELINE_QUERY, /name status webPath kind startedAt finishedAt duration/);
});

test('a pipeline reached twice is drawn once; the second trigger gets a duplicate stub', async () => {
  const c = fakeGraphqlClient([
    pipeline({ project: 'g/a', iid: 1, stages: ['s'], jobs: [
      job('one', 's', 'SUCCESS', { bridge: true, downstream: link('g/b', 2) }),
      job('two', 's', 'SUCCESS', { bridge: true, downstream: link('g/b', 2) }),
    ] }),
    pipeline({ project: 'g/b', iid: 2, source: 'pipeline', upstream: link('g/a', 1), stages: ['s'], jobs: [] }),
  ]);
  const { root } = await buildChain(c, { project: 'g/a', iid: '1' }, BASE);
  assert.equal(root.children[0].kind, 'pipeline');
  assert.equal(root.children[1].kind, 'stub');
  assert.equal(root.children[1].reason, 'duplicate');
  assert.equal(root.children[1].label, 'two');
});

test('a cached running pipeline loads in full every time, even with the same updatedAt', async () => {
  const list = standardChain();
  list[1].status = 'RUNNING';
  const { c, second } = await buildTwice(list, { project: 'group/backend', iid: '4812' }, () => {
    list[1].jobs.nodes[0].status = 'SUCCESS';
  });
  // backend and docs are finished: probed. deploy is running: loaded again without a probe.
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]).sort(), [['Details', 1], ['Probe', 2]]);
  assert.equal(second.root.children[0].stages[0].jobs[0].status, 'success');
});

test('a forced source skips the cache and loads every pipeline in full', async () => {
  const c = fakeGraphqlClient(standardChain());
  const cache = createPipelineCache();
  const start = { project: 'group/backend', iid: '4812', updatedAt: '2026-12-11T10:05:00Z' };
  await buildChain(c, start, BASE, createPipelineSource({ client: c, cache }));
  c.queries.length = 0;
  await buildChain(c, start, BASE, createPipelineSource({ client: c, cache, force: true }));
  assert.deepEqual(c.queries.map((q) => [q.name, q.size]), [['Details', 1], ['Details', 2]]);
});

test('an alias error in a detail query is a GitlabError of that pipeline only', async () => {
  const c = fakeGraphqlClient(standardChain());
  const inner = c.graphqlPartial;
  c.graphqlPartial = async (q, v) => {
    const out = await inner(q, v);
    if (v.p0 === 'group/deploy') return { data: { ...out.data, d0: null }, errors: [{ message: 'boom', path: ['d0'] }] };
    return out;
  };
  const results = await loadDetails(c, [{ project: 'group/deploy', iid: '991' }, { project: 'group/docs', iid: '207' }]);
  assert.ok(results.get('group/deploy#991').error instanceof GitlabError);
  assert.equal(results.get('group/docs#207').iid, '207');
});

test('normalizePipeline sets tag from refPath', async () => {
  const { normalizePipeline } = await import('../src/chain.js');
  const raw = { id: 'gid://gitlab/Ci::Pipeline/1', iid: '1', status: 'SUCCESS', ref: 'v1', refPath: 'refs/tags/v1', sha: 's', path: '/g/a/-/pipelines/1', project: { fullPath: 'g/a' }, stages: { nodes: [] }, jobs: { nodes: [] } };
  assert.equal(normalizePipeline(raw, 'https://gitlab.com').node.tag, true);
  assert.equal(normalizePipeline({ ...raw, refPath: 'refs/heads/v1' }, 'https://gitlab.com').node.tag, false);
  assert.equal(normalizePipeline({ ...raw, refPath: undefined }, 'https://gitlab.com').node.tag, false);
});

test('setCloneChildren puts cloned pipelines first, shifts trigger childIndex, and replaces the last ones', async () => {
  const { setCloneChildren } = await import('../src/chain.js');
  const triggered = { kind: 'pipeline', project: 'g/docs', children: [] };
  const node = {
    kind: 'pipeline', project: 'g/app', children: [triggered],
    stages: [{ name: 'deploy', jobs: [{ name: 'deploy', childIndex: null }, { name: 'trigger-docs', childIndex: 0 }] }],
  };
  const conf = (iid) => ({ kind: 'pipeline', project: 'g/conf', iid, children: [] });
  setCloneChildren(node, [{ node: conf('1'), useIndex: 0 }]);
  assert.deepEqual(node.children.map((c) => c.project), ['g/conf', 'g/docs']);
  assert.equal(node.children[0].viaClone, true);
  assert.equal(node.children[0].useIndex, 0);
  assert.equal(node.stages[0].jobs[1].childIndex, 1);
  setCloneChildren(node, [{ node: conf('2'), useIndex: 0 }]);
  assert.deepEqual(node.children.map((c) => c.iid ?? c.project), ['2', 'g/docs']);
  assert.equal(node.stages[0].jobs[1].childIndex, 1);
  setCloneChildren(node, []);
  assert.deepEqual(node.children, [triggered]);
  assert.equal(node.stages[0].jobs[1].childIndex, 0);
});

test('chainRefs leaves out clone children', async () => {
  const { chainRefs } = await import('../src/chain.js');
  const clone = { kind: 'pipeline', project: 'g/conf', iid: '9', viaClone: true, children: [] };
  const child = { kind: 'pipeline', project: 'g/docs', iid: '2', children: [] };
  const root = { kind: 'pipeline', project: 'g/app', iid: '1', children: [clone, child] };
  assert.deepEqual(chainRefs(root), [{ project: 'g/app', iid: '1' }, { project: 'g/docs', iid: '2' }]);
});
