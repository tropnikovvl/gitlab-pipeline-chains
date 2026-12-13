import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSnapshot, writeSnapshot, SNAPSHOT_VERSION } from '../src/snapshot.js';

const GITLAB = 'https://gitlab.com';

async function tempPath() {
  const dir = await mkdtemp(join(tmpdir(), 'snapshot-'));
  return { dir, path: join(dir, 'snapshot.json') };
}

const sample = () => ({
  version: SNAPSHOT_VERSION,
  savedAt: 1_000,
  gitlabUrl: GITLAB,
  result: { entries: [{ watch: { id: 'a1' }, chain: { kind: 'pipeline' }, error: null }], groups: [], branchSets: [] },
  checks: [['a1', { startIid: '5', startUpdatedAt: 't', checkedAt: 900, finished: true }]],
  pipelines: [['g/a#5', { updatedAt: 't', raw: { iid: '5' } }]],
  groupLists: [['g', { at: 800, projects: [{ path: 'g/a', defaultBranch: 'main' }] }]],
  branchLists: [['g/a#3', { defaultBranch: 'main', branches: [{ name: 'main' }] }]],
});

test('round trip keeps every field', async () => {
  const { path } = await tempPath();
  await writeSnapshot(path, sample());
  assert.deepEqual(await readSnapshot(path, { gitlabUrl: GITLAB }), { snapshot: sample() });
});

test('a missing file gives missing', async () => {
  const { path } = await tempPath();
  assert.deepEqual(await readSnapshot(path, { gitlabUrl: GITLAB }), { missing: true });
});

test('a file that does not parse is ignored', async () => {
  const { path } = await tempPath();
  await writeFile(path, '{ broken');
  assert.match((await readSnapshot(path, { gitlabUrl: GITLAB })).ignored, /does not parse/);
});

test('another version is ignored', async () => {
  const { path } = await tempPath();
  await writeSnapshot(path, { ...sample(), version: SNAPSHOT_VERSION + 1 });
  assert.match((await readSnapshot(path, { gitlabUrl: GITLAB })).ignored, /version/);
});

test('another gitlabUrl is ignored', async () => {
  const { path } = await tempPath();
  await writeSnapshot(path, sample());
  assert.match((await readSnapshot(path, { gitlabUrl: 'https://git.example.com' })).ignored, /gitlabUrl/);
});

test('a file without a result is ignored', async () => {
  const { path } = await tempPath();
  await writeFile(path, JSON.stringify({ version: SNAPSHOT_VERSION, gitlabUrl: GITLAB }));
  assert.match((await readSnapshot(path, { gitlabUrl: GITLAB })).ignored, /shape/);
});

test('write leaves no temporary file', async () => {
  const { dir, path } = await tempPath();
  await writeSnapshot(path, sample());
  assert.deepEqual(await readdir(dir), ['snapshot.json']);
});

test('a file with a bad shape is ignored', async () => {
  const { path } = await tempPath();
  const bad = [
    { ...sample(), savedAt: undefined },
    { ...sample(), result: { ...sample().result, entries: [null] } },
    { ...sample(), result: { ...sample().result, entries: [{ chain: {} }] } },
    { ...sample(), checks: [['a1']] },
    { ...sample(), pipelines: {} },
    { ...sample(), groupLists: [[1, { at: 0, projects: [] }]] },
    { ...sample(), branchLists: null },
  ];
  for (const snapshot of bad) {
    await writeFile(path, JSON.stringify(snapshot));
    assert.match((await readSnapshot(path, { gitlabUrl: GITLAB })).ignored ?? 'read', /shape/, JSON.stringify(snapshot).slice(0, 120));
  }
});

test('the file is indented JSON with one field per line', async () => {
  const { path } = await tempPath();
  await writeSnapshot(path, sample());
  const text = await readFile(path, 'utf8');
  assert.equal(text, JSON.stringify(sample(), null, 2) + '\n');
});
