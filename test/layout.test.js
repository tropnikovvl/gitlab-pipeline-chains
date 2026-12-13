import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutChain, summarizeChain, nodeHeight, pipelineNumber,
  NODE_WIDTH, COLUMN_GAP, ROW_GAP, HEADER_H, STAGE_H, JOB_H, STUB_H, USES_H,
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
  const e = l.edges.find((x) => x.x2 === docs.x && x.y2 === docs.y + HEADER_H / 2);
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

test('findDuplicates keeps one lane per root pipeline, preferring the root project', async () => {
  const { findDuplicates } = await import('../public/layout.js');
  const root = chain();
  const entry = (id, project, c) => ({ watch: { id, project }, chain: c });
  const entries = [
    entry('d', 'group/deploy', root),
    entry('b', 'group/backend', root),
    entry('x', 'group/docs', root),
    entry('o', 'other', p('other', 1, 'success', [])),
    entry('e', 'broken', null),
  ];
  assert.deepEqual([...findDuplicates(entries)], [['d', 'b'], ['x', 'b']]);
});

test('findDuplicates looks through an upstream-hidden stub', async () => {
  const { findDuplicates } = await import('../public/layout.js');
  const inner = chain();
  const wrapped = stub('upstream-hidden', [inner]);
  const dup = findDuplicates([
    { watch: { id: 'a', project: 'group/backend' }, chain: wrapped },
    { watch: { id: 'b', project: 'group/docs' }, chain: inner },
  ]);
  assert.deepEqual([...dup], [['b', 'a']]);
});

test('subgroupOf gives the subgroup path inside the group, empty for direct projects', async () => {
  const { subgroupOf } = await import('../public/layout.js');
  assert.equal(subgroupOf('top/app', 'top'), '');
  assert.equal(subgroupOf('top/e2e/backend', 'top'), 'e2e');
  assert.equal(subgroupOf('top/e2e/inner/web', 'top'), 'e2e/inner');
});

test('buildGroupTree nests subgroups and sorts projects and subgroups by name', async () => {
  const { buildGroupTree, treeEntries } = await import('../public/layout.js');
  const e = (project) => ({ watch: { project, group: { path: 'top' } } });
  const tree = buildGroupTree([e('top/e2e/inner/web'), e('top/refs/gateway'), e('top/e2e/notify'), e('top/app'), e('top/e2e/backend')], 'top');
  const shape = (n) => ({ path: n.path, projects: n.entries.map((x) => x.watch.project), children: n.children.map(shape) });
  assert.deepEqual(shape(tree), {
    path: '', projects: ['top/app'], children: [
      { path: 'e2e', projects: ['top/e2e/backend', 'top/e2e/notify'], children: [
        { path: 'e2e/inner', projects: ['top/e2e/inner/web'], children: [] },
      ] },
      { path: 'refs', projects: ['top/refs/gateway'], children: [] },
    ],
  });
  assert.equal(tree.children[0].name, 'e2e');
  assert.equal(tree.children[0].children[0].name, 'inner');
  assert.deepEqual(treeEntries(tree.children[0]).map((x) => x.watch.project), ['top/e2e/backend', 'top/e2e/notify', 'top/e2e/inner/web']);
});

const sortEntry = (project, status, createdAt, error = null) => ({
  watch: { id: project, project },
  chain: status ? { kind: 'pipeline', id: project, project, status, createdAt, stages: [], children: [] } : null,
  error,
});

test('sortEntries: added keeps the order, newest, problems and name reorder', async () => {
  const { sortEntries } = await import('../public/layout.js');
  const list = [
    sortEntry('g/old-ok', 'success', '2026-12-01T00:00:00Z'),
    sortEntry('g/new-ok', 'success', '2026-12-10T00:00:00Z'),
    sortEntry('g/mid-fail', 'failed', '2026-12-05T00:00:00Z'),
    sortEntry('g/run', 'running', '2026-12-02T00:00:00Z'),
    sortEntry('g/broken', null, null, 'Not found in GitLab (404)'),
  ];
  const names = (mode) => sortEntries(list, mode).map((e) => e.watch.project);
  assert.deepEqual(names('added'), ['g/old-ok', 'g/new-ok', 'g/mid-fail', 'g/run', 'g/broken']);
  assert.deepEqual(names('newest'), ['g/new-ok', 'g/mid-fail', 'g/run', 'g/old-ok', 'g/broken']);
  assert.deepEqual(names('problems'), ['g/mid-fail', 'g/broken', 'g/run', 'g/new-ok', 'g/old-ok']);
  assert.deepEqual(names('name'), ['g/broken', 'g/mid-fail', 'g/new-ok', 'g/old-ok', 'g/run']);
});

test('sortTree orders subgroups by their newest or worst member', async () => {
  const { buildGroupTree, sortTree } = await import('../public/layout.js');
  const member = (project, status, createdAt) => ({ ...sortEntry(project, status, createdAt), watch: { id: project, project, group: { path: 'top' } } });
  const entries = [
    member('top/a/x', 'success', '2026-12-01T00:00:00Z'),
    member('top/b/y', 'failed', '2026-11-01T00:00:00Z'),
    member('top/c/z', 'success', '2026-12-09T00:00:00Z'),
  ];
  const order = (mode) => sortTree(buildGroupTree(entries, 'top'), mode).children.map((c) => c.name);
  assert.deepEqual(order('added'), ['a', 'b', 'c']);
  assert.deepEqual(order('newest'), ['c', 'a', 'b']);
  assert.deepEqual(order('problems'), ['b', 'c', 'a']);
});

test('groupSortKey takes the newest time and the worst status of the members', async () => {
  const { groupSortKey } = await import('../public/layout.js');
  const key = groupSortKey('grp', [
    sortEntry('g/a', 'success', '2026-12-09T00:00:00Z'),
    sortEntry('g/b', 'failed', '2026-12-01T00:00:00Z'),
  ]);
  assert.equal(key.time, Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(key.rank, 0);
  assert.equal(key.name, 'grp');
});

test('formatDuration uses s, m s and h m', async () => {
  const { formatDuration } = await import('../public/layout.js');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(42.7), '42s');
  assert.equal(formatDuration(192), '3m 12s');
  assert.equal(formatDuration(3840), '1h 4m');
  assert.equal(formatDuration(null), '');
});

test('elapsed gives finished minus started, or now minus started while running', async () => {
  const { elapsed } = await import('../public/layout.js');
  assert.equal(elapsed('2026-12-11T10:00:00Z', '2026-12-11T10:02:05Z'), 125);
  assert.equal(elapsed('2026-12-11T10:00:00Z', null, Date.parse('2026-12-11T10:00:30Z')), 30);
  assert.equal(elapsed(null, null), null);
});

test('an empty lane is neither a problem nor running', async () => {
  const { entrySortKey } = await import('../public/layout.js');
  assert.equal(entrySortKey({ watch: { project: 'g/x' }, chain: null, error: null, empty: true }).rank, 2);
});

test('matchesSearch looks at project, ref, group, chain projects and status; all words must match', async () => {
  const { matchesSearch } = await import('../public/layout.js');
  const entry = {
    watch: { project: 'top/e2e/backend', ref: { type: 'branch', name: 'feature/login' }, group: { path: 'top' } },
    chain: chain(),
    error: null,
  };
  assert.equal(matchesSearch(entry, ''), true);
  assert.equal(matchesSearch(entry, 'BACKEND'), true);
  assert.equal(matchesSearch(entry, 'login'), true);
  assert.equal(matchesSearch(entry, 'docs'), true);
  assert.equal(matchesSearch(entry, 'top'), true);
  assert.equal(matchesSearch(entry, 'backend login'), true);
  assert.equal(matchesSearch(entry, 'backend nothing'), false);
  assert.equal(matchesSearch(entry, 'frontend'), false);
  assert.equal(matchesSearch(entry, 'success'), true);
});

test('matchesSearch matches a latest-tag watch by the shown tag and by "latest tag"', async () => {
  const { matchesSearch } = await import('../public/layout.js');
  const root = { ...p('g/front', 9, 'success', []), ref: 'v1.1.0' };
  const entry = { watch: { project: 'g/front', ref: { type: 'latest-tag' } }, chain: root, error: null };
  assert.equal(matchesSearch(entry, 'v1.1'), true);
  assert.equal(matchesSearch(entry, 'latest tag'), true);
});

test('branch lanes of an active-branches project sort by branch name', async () => {
  const { entrySortKey } = await import('../public/layout.js');
  const key = entrySortKey({ watch: { project: 'g/app', ref: { type: 'branch', name: 'Develop' }, parent: { id: 'w' } }, chain: null, error: null });
  assert.equal(key.name, 'develop');
});

test('entrySortKey of an active-branches project without lanes uses the project name', async () => {
  const { entrySortKey } = await import('../public/layout.js');
  const ref = { type: 'active-branches', days: 7 };
  const placeholder = { placeholder: true, watch: { id: 'w1 ', project: 'g/sub/App', ref, parent: { id: 'w1', project: 'g/sub/App', ref } } };
  assert.equal(entrySortKey(placeholder).name, 'app');
});

const uses = (project, branch) => ({ project, branch, sha: 'abcdef0123', committedAt: null, commitUrl: null, pipeline: null, changedAfter: false, problem: null });

test('nodeHeight grows by USES_H per uses entry, and trigger edges move down with it', () => {
  assert.equal(USES_H, 18);
  const root = chain();
  // Only the edges that leave the root move: its children keep their place.
  const rootEdges = (l) => l.edges.filter((e) => e.x1 === NODE_WIDTH).map((e) => e.y1);
  const before = rootEdges(layoutChain(root));
  root.uses = [uses('path/to/conf', 'v1')];
  assert.equal(nodeHeight(root), HEADER_H + USES_H + 2 * STAGE_H + 3 * JOB_H + 8);
  assert.deepEqual(rootEdges(layoutChain(root)), before.map((y) => y + USES_H));
});

test('search matches the cloned repository and branch of a node', async () => {
  const { matchesSearch } = await import('../public/layout.js');
  const root = chain();
  root.children[0].uses = [uses('path/to/conf', 'release-7')];
  const entry = { watch: { project: 'group/backend', ref: { type: 'branch', name: 'main' } }, chain: root, error: null };
  assert.equal(matchesSearch(entry, 'conf'), true);
  assert.equal(matchesSearch(entry, 'release-7'), true);
  assert.equal(matchesSearch(entry, 'nothing-like-this'), false);
});

test('a clone child is drawn from its uses row with a clone edge, triggers keep their rows', () => {
  const root = chain();
  root.uses = [uses('group/conf', 'v1')];
  const conf = { ...p('group/conf', 9, 'failed', [{ name: 'validate', jobs: [j('validate')] }]), viaClone: true, useIndex: 0 };
  root.children.unshift(conf);
  for (const s of root.stages) for (const job of s.jobs) if (job.childIndex !== null) job.childIndex += 1;
  const l = layoutChain(root);
  const confBox = boxOf(l, 'group/conf');
  const cloneEdge = l.edges.find((e) => e.x2 === confBox.x && e.y2 === confBox.y + HEADER_H / 2);
  assert.equal(cloneEdge.clone, true);
  assert.equal(cloneEdge.y1, HEADER_H + USES_H / 2);
  const docs = boxOf(l, 'group/docs');
  const docsEdge = l.edges.find((e) => e.x2 === docs.x && e.y2 === docs.y + HEADER_H / 2);
  assert.equal(docsEdge.clone, false);
  assert.equal(docsEdge.y1, HEADER_H + USES_H + 2 * STAGE_H + 2 * JOB_H + JOB_H / 2);
  // The cloned pipeline does not count in the lane summary: its failure is not the deploy's.
  assert.deepEqual([summarizeChain(root).pipelines, summarizeChain(root).failed], [3, 1]);
});

test('countMemberStatus: a member without pipelines does not hide "all passed"', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const ok = { chain: p('g/a', 1, 'success', []), error: null };
  const empty = { chain: null, error: null, empty: true };
  assert.deepEqual(countMemberStatus([ok, empty]), { failed: 0, running: 0, canceled: 0, skipped: 0, success: 1, allPassed: true });
});

test('countMemberStatus: errors count as failed, running and pending as running', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const members = [
    { chain: null, error: 'boom' },
    { chain: p('g/a', 1, 'running', []), error: null },
    { chain: p('g/b', 2, 'pending', []), error: null },
    { chain: p('g/c', 3, 'success', []), error: null },
  ];
  assert.deepEqual(countMemberStatus(members), { failed: 1, running: 2, canceled: 0, skipped: 0, success: 1, allPassed: false });
});

test('countMemberStatus: only members without pipelines give no "all passed"', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  assert.deepEqual(countMemberStatus([{ chain: null, error: null, empty: true }]), { failed: 0, running: 0, canceled: 0, skipped: 0, success: 0, allPassed: false });
});

test('countMemberStatus: canceled and skipped lanes have their own counts, manual lanes do not count', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const members = ['canceled', 'manual', 'manual', 'skipped', 'success']
    .map((status, i) => ({ chain: p(`g/${i}`, i, status, []), error: null }));
  assert.deepEqual(countMemberStatus(members), { failed: 0, running: 0, canceled: 1, skipped: 1, success: 1, allPassed: false });
});

test('countMemberStatus: every active status counts as running', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const members = ['created', 'waiting_for_resource', 'preparing', 'scheduled', 'canceling']
    .map((status, i) => ({ chain: p(`g/${i}`, i, status, []), error: null }));
  assert.deepEqual(countMemberStatus(members), { failed: 0, running: 5, canceled: 0, skipped: 0, success: 0, allPassed: false });
});

test('countMemberStatus: a manual lane does not hide "all passed"', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const members = ['success', 'manual', 'success'].map((status, i) => ({ chain: p(`g/${i}`, i, status, []), error: null }));
  assert.deepEqual(countMemberStatus(members), { failed: 0, running: 0, canceled: 0, skipped: 0, success: 2, allPassed: true });
});

test('memberStatusParts: passed first, then failed, running, canceled, skipped; zero counts are left out', async () => {
  const { memberStatusParts } = await import('../public/layout.js');
  const parts = memberStatusParts({ failed: 1, running: 2, canceled: 0, skipped: 3, success: 4, allPassed: false });
  assert.deepEqual(parts, [
    { status: 'success', text: '4 passed' },
    { status: 'failed', text: '1 failed' },
    { status: 'running', text: '2 running' },
    { status: 'skipped', text: '3 skipped' },
  ]);
});

test('memberStatusParts: "all passed (N)" when every counted lane passed, nothing without counts', async () => {
  const { memberStatusParts } = await import('../public/layout.js');
  const zero = { failed: 0, running: 0, canceled: 0, skipped: 0 };
  assert.deepEqual(memberStatusParts({ ...zero, success: 2, allPassed: true }), [{ status: 'success', text: 'all passed (2)' }]);
  assert.deepEqual(memberStatusParts({ ...zero, success: 0, allPassed: false }), []);
});

test('countMemberStatus: a lane whose chain has a failed pipeline counts as failed', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const childFailed = { chain: p('g/a', 1, 'success', [], [p('g/b', 2, 'failed', [])]), error: null };
  const ok = { chain: p('g/c', 3, 'success', [], [p('g/d', 4, 'success', [])]), error: null };
  assert.deepEqual(countMemberStatus([childFailed, ok]), { failed: 1, running: 0, canceled: 0, skipped: 0, success: 1, allPassed: false });
});

test('countMemberStatus: a failed pipeline of a cloned repository does not fail the lane', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const clone = { ...p('g/conf', 9, 'failed', []), viaClone: true };
  const lane = { chain: p('g/app', 1, 'success', [], [clone]), error: null };
  assert.deepEqual(countMemberStatus([lane]), { failed: 0, running: 0, canceled: 0, skipped: 0, success: 1, allPassed: true });
});

test('countMemberStatus: lanes shown in another lane do not count', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const lane = (id, status) => ({ watch: { id }, chain: p(`g/${id}`, 1, status, []), error: null });
  const duplicates = new Map([['b', 'a']]);
  assert.deepEqual(countMemberStatus([lane('a', 'failed'), lane('b', 'failed'), lane('c', 'success')], duplicates),
    { failed: 1, running: 0, canceled: 0, skipped: 0, success: 1, allPassed: false });
});

// ---------- manual pipelines ----------

const wj = (name, status, extra = {}) => ({ name, status, allowFailure: null, scheduledAt: null, ...extra });
const stagesOf = (...stages) => stages.map(([name, ...jobs]) => ({ name, jobs }));
const rollbackWaiting = (iid = 1) => p(`g/rw${iid}`, iid, 'manual',
  stagesOf(['deploy', wj('deploy', 'success')], ['rollback', wj('rollback', 'manual', { allowFailure: false })]));

test('pipelineStatus: a manual pipeline with a successful job and no failed job is success', async () => {
  const { pipelineStatus } = await import('../public/layout.js');
  assert.equal(pipelineStatus(rollbackWaiting()), 'success');
});

test('pipelineStatus: a manual pipeline without a successful job stays manual', async () => {
  const { pipelineStatus } = await import('../public/layout.js');
  assert.equal(pipelineStatus(p('g/m', 1, 'manual', stagesOf(['build', wj('build', 'manual', { allowFailure: false })]))), 'manual');
  assert.equal(pipelineStatus(p('g/m', 2, 'manual', [])), 'manual');
});

test('pipelineStatus: a failed job keeps manual unless allowFailure is true', async () => {
  const { pipelineStatus } = await import('../public/layout.js');
  const withLint = (allowFailure) => p('g/m', 1, 'manual', stagesOf(
    ['test', wj('lint', 'failed', { allowFailure }), wj('unit', 'success')],
    ['deploy', wj('deploy', 'manual', { allowFailure: false })]));
  assert.equal(pipelineStatus(withLint(null)), 'manual');
  assert.equal(pipelineStatus(withLint(false)), 'manual');
  assert.equal(pipelineStatus(withLint(true)), 'success');
});

test('pipelineStatus: other statuses pass through', async () => {
  const { pipelineStatus } = await import('../public/layout.js');
  for (const status of ['failed', 'running', 'success', 'canceled']) {
    assert.equal(pipelineStatus(p('g/x', 1, status, stagesOf(['deploy', wj('deploy', 'success')]))), status);
  }
});

test('jobWaitLabel: manual jobs', async () => {
  const { jobWaitLabel } = await import('../public/layout.js');
  const node = rollbackWaiting();
  assert.deepEqual(jobWaitLabel(node, 1, wj('rollback', 'manual', { allowFailure: false })),
    { short: 'blocks', full: 'not started: waits for a manual start and blocks the pipeline' });
  assert.deepEqual(jobWaitLabel(node, 1, wj('rollback', 'manual', { allowFailure: true })),
    { short: 'optional', full: 'not started: optional, waits for a manual start' });
  assert.deepEqual(jobWaitLabel(node, 1, wj('rollback', 'manual')),
    { short: 'manual', full: 'not started: waits for a manual start' });
});

test('jobWaitLabel: a created job after blocking manual jobs', async () => {
  const { jobWaitLabel } = await import('../public/layout.js');
  const verify = wj('verify', 'created');
  const node = p('g/dw', 1, 'manual', stagesOf(
    ['build', wj('build', 'success')],
    ['deploy', wj('deploy', 'manual', { allowFailure: false }), wj('approve', 'manual', { allowFailure: false }), wj('notes', 'manual', { allowFailure: true })],
    ['verify', verify]));
  assert.deepEqual(jobWaitLabel(node, 2, verify), { short: 'waits', full: 'not started: waits for deploy, approve' });
});

test('jobWaitLabel: a created job without a blocking manual job before it gets no label', async () => {
  const { jobWaitLabel } = await import('../public/layout.js');
  const verify = wj('verify', 'created');
  const node = p('g/c', 1, 'running', stagesOf(['build', wj('build', 'running')], ['verify', verify]));
  assert.equal(jobWaitLabel(node, 1, verify), null);
});

test('jobWaitLabel: a scheduled job', async () => {
  const { jobWaitLabel } = await import('../public/layout.js');
  const at = '2026-12-12T14:30:00Z';
  const job = wj('deploy', 'scheduled', { scheduledAt: at });
  assert.deepEqual(jobWaitLabel(p('g/s', 1, 'scheduled', stagesOf(['deploy', job])), 0, job), {
    short: `at ${new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`,
    full: `not started: starts at ${new Date(at).toLocaleString('en-GB')}`,
  });
});

test('jobWaitLabel: success, failed and running jobs get no label', async () => {
  const { jobWaitLabel } = await import('../public/layout.js');
  const node = rollbackWaiting();
  for (const status of ['success', 'failed', 'running', 'skipped']) assert.equal(jobWaitLabel(node, 0, wj('deploy', status)), null);
});

test('countMemberStatus: a manual lane with a passed deploy counts as passed', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const members = [{ chain: p('g/ok', 9, 'success', []), error: null }, { chain: rollbackWaiting(), error: null }];
  assert.deepEqual(countMemberStatus(members), { failed: 0, running: 0, canceled: 0, skipped: 0, success: 2, allPassed: true });
});

test('countMemberStatus: a passed manual root with a failed child counts as failed', async () => {
  const { countMemberStatus } = await import('../public/layout.js');
  const root = rollbackWaiting();
  root.children = [p('g/child', 5, 'failed', [])];
  assert.deepEqual(countMemberStatus([{ chain: root, error: null }]), { failed: 1, running: 0, canceled: 0, skipped: 0, success: 0, allPassed: false });
});

test('depStatus: the icon of a clone line follows the drawn status of its clone node', async () => {
  const { depStatus } = await import('../public/layout.js');
  const dep = { pipeline: { iid: '1', status: 'manual' } };
  assert.equal(depStatus(dep, rollbackWaiting()), 'success');
  assert.equal(depStatus(dep, null), 'manual');
  assert.equal(depStatus({ pipeline: null }, null), null);
});
