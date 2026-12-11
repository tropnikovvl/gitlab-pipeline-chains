import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildChain, normalizePipeline } from '../src/chain.js';
import { GitlabNotFoundError } from '../src/gitlab-client.js';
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
  assert.ok(c.calls.length < 10);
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

test('a shared cache loads each pipeline once across chains', async () => {
  const c = fakeGraphqlClient(standardChain());
  const shared = new Map();
  await Promise.all([
    buildChain(c, { project: 'group/backend', iid: '4812' }, BASE, shared),
    buildChain(c, { project: 'group/deploy', iid: '991' }, BASE, shared),
    buildChain(c, { project: 'group/docs', iid: '207' }, BASE, shared),
  ]);
  assert.equal(c.calls.length, 3);
});

test('child pipelines of one node load in parallel, order kept', async () => {
  const children = ['c1', 'c2', 'c3'];
  const list = [
    pipeline({
      project: 'g/root', iid: 1, stages: ['s'],
      jobs: children.map((c, i) => job(`trg-${c}`, 's', 'SUCCESS', { bridge: true, downstream: link(`g/${c}`, i + 2) })),
    }),
    ...children.map((c, i) => pipeline({ project: `g/${c}`, iid: i + 2, source: 'pipeline', upstream: link('g/root', 1), stages: ['s'], jobs: [] })),
  ];
  const inner = fakeGraphqlClient(list);
  let active = 0;
  let peak = 0;
  const slow = {
    async graphql(q, v) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return inner.graphql(q, v);
    },
  };
  const { root } = await buildChain(slow, { project: 'g/root', iid: '1' }, BASE);
  assert.equal(peak, 3);
  assert.deepEqual(root.children.map((n) => n.project), ['g/c1', 'g/c2', 'g/c3']);
  assert.deepEqual(root.stages[0].jobs.map((j) => j.childIndex), [0, 1, 2]);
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

test('the pipeline query asks for start, finish and duration', async () => {
  const { PIPELINE_QUERY } = await import('../src/chain.js');
  assert.match(PIPELINE_QUERY, /id iid status ref sha createdAt startedAt finishedAt path source/);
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
