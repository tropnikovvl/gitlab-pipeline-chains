import { readFile, writeFile, rename } from 'node:fs/promises';

export function validateRef(ref) {
  if (!ref || typeof ref !== 'object') return 'has no "ref"';
  if (ref.type === 'latest-tag') return null;
  if ((ref.type === 'branch' || ref.type === 'tag') && typeof ref.name === 'string' && ref.name) return null;
  if (ref.type === 'active-branches' && Number.isInteger(ref.days) && ref.days >= 1 && ref.days <= 365
    && (ref.excluded === undefined || (Array.isArray(ref.excluded) && ref.excluded.every((b) => typeof b === 'string')))) {
    return null;
  }
  return 'has an invalid "ref": use {"type":"branch","name":"..."}, {"type":"tag","name":"..."} or {"type":"latest-tag"}';
}

function validateGroupWatch(w) {
  if (typeof w.group !== 'string' || !w.group) return 'has an empty "group"';
  if (w.ref !== undefined) {
    const problem = validateRef(w.ref);
    if (problem) return problem;
  }
  if (w.overrides !== undefined) {
    if (!w.overrides || typeof w.overrides !== 'object') return 'has invalid "overrides"';
    for (const ref of Object.values(w.overrides)) {
      const problem = validateRef(ref);
      if (problem) return `has an override that ${problem}`;
    }
  }
  if (w.excluded !== undefined && !(Array.isArray(w.excluded) && w.excluded.every((p) => typeof p === 'string'))) {
    return 'has invalid "excluded"';
  }
  return null;
}

function validateWatch(w) {
  if (!w || typeof w !== 'object') return 'is not an object';
  if (typeof w.id !== 'string' || !w.id) return 'has no "id"';
  if ('group' in w) return validateGroupWatch(w);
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

// Writes a temporary file and renames it, so a crash never leaves half a file.
export async function writeWatches(path, list) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(list, null, 2) + '\n');
  await rename(tmp, path);
}
