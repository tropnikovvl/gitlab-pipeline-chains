import { readFile, writeFile } from 'node:fs/promises';

export function validateRef(ref) {
  if (!ref || typeof ref !== 'object') return 'has no "ref"';
  if (ref.type === 'latest-tag') return null;
  if ((ref.type === 'branch' || ref.type === 'tag') && typeof ref.name === 'string' && ref.name) return null;
  return 'has an invalid "ref": use {"type":"branch","name":"..."}, {"type":"tag","name":"..."} or {"type":"latest-tag"}';
}

function validateWatch(w) {
  if (!w || typeof w !== 'object') return 'is not an object';
  if (typeof w.id !== 'string' || !w.id) return 'has no "id"';
  if (typeof w.project !== 'string' || !w.project) return 'has no "project"';
  return validateRef(w.ref);
}

export async function readWatches(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new Error('watches.json: ' + e.message);
  }
  let list;
  try {
    list = JSON.parse(text);
  } catch (e) {
    throw new Error('watches.json: ' + e.message);
  }
  if (!Array.isArray(list)) throw new Error('watches.json: expected an array of watches');
  list.forEach((w, i) => {
    const problem = validateWatch(w);
    if (problem) throw new Error(`watches.json: entry ${i} ${problem}`);
  });
  return list;
}

export async function writeWatches(path, list) {
  await writeFile(path, JSON.stringify(list, null, 2) + '\n');
}
