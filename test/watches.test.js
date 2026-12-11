import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWatches, writeWatches } from '../src/watches.js';

const tmp = () => mkdtemp(join(tmpdir(), 'watches-'));

test('readWatches: missing file -> []', async () => {
  assert.deepEqual(await readWatches(join(await tmp(), 'none.json')), []);
});

test('readWatches: broken JSON -> error mentioning watches.json', async () => {
  const p = join(await tmp(), 'w.json');
  await writeFile(p, '[{ broken');
  await assert.rejects(readWatches(p), /watches\.json: /);
});

test('readWatches: non-array JSON -> error', async () => {
  const p = join(await tmp(), 'w.json');
  await writeFile(p, '{"a":1}');
  await assert.rejects(readWatches(p), /watches\.json: /);
});

test('writeWatches writes indented JSON that reads back', async () => {
  const p = join(await tmp(), 'w.json');
  const list = [{ id: 'a', project: 'g/r', ref: { type: 'latest-tag' } }];
  await writeWatches(p, list);
  assert.match(await readFile(p, 'utf8'), /\n  \{/);
  assert.deepEqual(await readWatches(p), list);
});

test('readWatches: entry without a valid ref -> error naming the entry index', async () => {
  const p = join(await tmp(), 'w.json');
  await writeFile(p, JSON.stringify([
    { id: 'a', project: 'g/r', ref: { type: 'latest-tag' } },
    { id: 'b', project: 'g/r' },
  ]));
  await assert.rejects(readWatches(p), /watches\.json: entry 1 /);
});

test('readWatches: null entry -> error', async () => {
  const p = join(await tmp(), 'w.json');
  await writeFile(p, '[null]');
  await assert.rejects(readWatches(p), /watches\.json: entry 0 /);
});

test('validateRef accepts a named tag and rejects a tag without a name', async () => {
  const { validateRef } = await import('../src/watches.js');
  assert.equal(validateRef({ type: 'tag', name: 'v1' }), null);
  assert.match(validateRef({ type: 'tag' }), /invalid "ref"/);
});

test('validateRef accepts active-branches with a window of 1 to 365 days and an excluded list', async () => {
  const { validateRef } = await import('../src/watches.js');
  assert.equal(validateRef({ type: 'active-branches', days: 7 }), null);
  assert.equal(validateRef({ type: 'active-branches', days: 30, excluded: ['a'] }), null);
  assert.match(validateRef({ type: 'active-branches', days: 0 }), /invalid "ref"/);
  assert.match(validateRef({ type: 'active-branches' }), /invalid "ref"/);
  assert.match(validateRef({ type: 'active-branches', days: 7, excluded: [1] }), /invalid "ref"/);
});
