import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutChain, summarizeChain, nodeHeight, pipelineNumber,
  NODE_WIDTH, COLUMN_GAP, ROW_GAP, HEADER_H, STAGE_H, JOB_H, STUB_H,
} from '../public/layout.js';

const j = (name, childIndex = null) => ({ name, status: 'success', webUrl: '', isTrigger: childIndex !== null, childIndex });
const p = (project, iid, status, stages, children = []) =>
  ({ kind: 'pipeline', id: `${project}#${iid}`, iid: String(iid), project, status, stages, children });
const stub = (reason, children = []) => ({ kind: 'stub', reason, label: 'x', status: 'skipped', children });

function chain() {
  const deploy = p('group/deploy', 991, 'failed',
    [{ name: 'apply', jobs: [j('apply-prod')] }, { name: 'notify', jobs: [j('trigger-notify', 0)] }],
    [stub('not-created')]);
  const docs = p('group/docs', 207, 'success', [{ name: 'publish', jobs: [j('pages')] }]);
  return p('group/backend', 4812, 'success',
    [{ name: 'build', jobs: [j('compile')] }, { name: 'deploy', jobs: [j('trigger-deploy', 0), j('trigger-docs', 1)] }],
    [deploy, docs]);
}

const boxOf = (l, project) => l.boxes.find((b) => b.node.project === project);

test('nodeHeight for pipeline and stub', () => {
  assert.equal(nodeHeight(chain()), HEADER_H + 2 * STAGE_H + 3 * JOB_H + 8);
  assert.equal(nodeHeight(stub('no-access')), STUB_H);
});

test('children are in next column', () => {
  const l = layoutChain(chain());
  assert.equal(boxOf(l, 'group/backend').x, 0);
  assert.equal(boxOf(l, 'group/deploy').x, NODE_WIDTH + COLUMN_GAP);
  assert.equal(boxOf(l, 'group/docs').x, NODE_WIDTH + COLUMN_GAP);
  assert.equal(l.boxes.find((b) => b.node.kind === 'stub').x, 2 * (NODE_WIDTH + COLUMN_GAP));
});

test('siblings do not overlap', () => {
  const l = layoutChain(chain());
  const deploy = boxOf(l, 'group/deploy');
  assert.ok(boxOf(l, 'group/docs').y >= deploy.y + deploy.h + ROW_GAP);
  assert.equal(l.width, 3 * NODE_WIDTH + 2 * COLUMN_GAP);
  assert.ok(l.height >= boxOf(l, 'group/docs').y + boxOf(l, 'group/docs').h);
});

test('edge starts at trigger job row', () => {
  const l = layoutChain(chain());
  const docs = boxOf(l, 'group/docs');
  const e = l.edges.find((x) => x.x2 === docs.x && x.y2 === docs.y + 20);
  // trigger-docs: stage headers for build and deploy, 1 job in build, 1 job before it in deploy.
  assert.equal(e.y1, 0 + HEADER_H + 2 * STAGE_H + 2 * JOB_H + JOB_H / 2);
  assert.equal(e.x1, NODE_WIDTH);
  assert.equal(e.dashed, false);
});

test('edge to stub is dashed', () => {
  const l = layoutChain(chain());
  const s = l.boxes.find((b) => b.node.kind === 'stub');
  assert.equal(l.edges.find((e) => e.x2 === s.x).dashed, true);
});

test('upstream-hidden stub links from its middle', () => {
  const l = layoutChain(stub('upstream-hidden', [chain()]));
  const e = l.edges.find((x) => x.x2 === NODE_WIDTH + COLUMN_GAP && x.y1 === STUB_H / 2);
  assert.ok(e);
});

test('summary counts and line', () => {
  assert.deepEqual(summarizeChain(chain()), { pipelines: 3, failed: 1, line: 'backend #4812 → deploy #991, docs #207' });
});

test('pipelineNumber prefers the id from webUrl, falls back to iid', () => {
  assert.equal(pipelineNumber({ iid: '7', webUrl: 'https://gitlab.com/g/r/-/pipelines/3183308869' }), '3183308869');
  assert.equal(pipelineNumber({ iid: '7' }), '7');
});
