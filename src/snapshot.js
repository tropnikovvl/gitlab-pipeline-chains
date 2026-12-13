import { readFile, writeFile, rename } from 'node:fs/promises';

// The state of the last full refresh, kept on disk, so the page has data at once after a
// server start and the first refresh reuses finished pipelines. The file is only a start state:
// a bad one is ignored, and the server starts without it.

// A snapshot with another version is ignored. Raise it when the shape changes.
export const SNAPSHOT_VERSION = 1;

// -> { snapshot } | { ignored: reason } | { missing: true }
export async function readSnapshot(path, { gitlabUrl }) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { missing: true };
    return { ignored: `cannot be read: ${e.message}` };
  }
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch (e) {
    return { ignored: `does not parse: ${e.message}` };
  }
  if (snapshot?.version !== SNAPSHOT_VERSION) return { ignored: `version ${snapshot?.version} is not ${SNAPSHOT_VERSION}` };
  // A snapshot of another GitLab has other projects and pipelines.
  if (snapshot.gitlabUrl !== gitlabUrl) return { ignored: `gitlabUrl ${snapshot.gitlabUrl} is not ${gitlabUrl}` };
  const problem = shapeProblem(snapshot);
  if (problem) return { ignored: `bad shape: ${problem}` };
  return { snapshot };
}

const isPairs = (list, keyType = 'string') => Array.isArray(list)
  && list.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === keyType && p[1] && typeof p[1] === 'object');

// A hand-edited or cut file must not stop the server: createApp trusts what passes here.
function shapeProblem(snapshot) {
  if (!Number.isFinite(snapshot.savedAt)) return 'savedAt';
  const { result } = snapshot;
  if (!Array.isArray(result?.entries) || !Array.isArray(result.groups) || !Array.isArray(result.branchSets)) return 'result';
  if (!result.entries.every((e) => e && typeof e === 'object' && typeof e.watch?.id === 'string')) return 'result entries';
  for (const key of ['checks', 'pipelines', 'groupLists', 'branchLists']) {
    if (!isPairs(snapshot[key])) return key;
  }
  return null;
}

// Writes a temporary file and renames it, so a crash never leaves half a file.
// The JSON is indented, so a person can read the file.
export async function writeSnapshot(path, snapshot) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(snapshot, null, 2) + '\n');
  await rename(tmp, path);
}
