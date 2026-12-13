import { projectId, GitlabAuthError } from './gitlab-client.js';

// A group watch keeps only the group path. Every refresh expands it into one lane per project,
// so new projects appear and archived or deleted ones disappear without a new link.

const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_PAGES = 50;

export const memberId = (groupWatchId, project) => `${groupWatchId}:${project}`;

export function parseMemberId(id) {
  const i = id.indexOf(':');
  return i < 0 ? null : { groupId: id.slice(0, i), project: id.slice(i + 1) };
}

// Reads the projects of a group with its subgroups and keeps the list for ttlMs.
// If a later read fails, the last list stays in use.
export function createGroupResolver({ client, ttlMs = DEFAULT_TTL_MS, now = Date.now }) {
  const cache = new Map();
  // Retry-After of the last read of a path that got 429 and fell back to the last list.
  const waits = new Map();

  async function read(path) {
    const group = await client.rest(`/groups/${projectId(path)}`);
    const projects = [];
    let page = 1;
    for (let i = 0; i < MAX_PAGES && page; i += 1) {
      const { data, nextPage } = await client.restPage(`/groups/${group.id}/projects`, {
        include_subgroups: true, archived: false, order_by: 'path', sort: 'asc', per_page: 100, page,
      });
      projects.push(...data.map((p) => ({ path: p.path_with_namespace, defaultBranch: p.default_branch ?? null })));
      page = nextPage;
    }
    return projects;
  }

  return {
    async projects(path) {
      const hit = cache.get(path);
      if (hit && now() - hit.at < ttlMs) return hit.projects;
      try {
        const projects = await read(path);
        cache.set(path, { at: now(), projects });
        waits.delete(path);
        return projects;
      } catch (e) {
        if (hit && !(e instanceof GitlabAuthError)) {
          if (e.retryAfterSec) waits.set(path, e.retryAfterSec);
          return hit.projects;
        }
        throw e;
      }
    },
    // Seconds GitLab asked to wait when the last read of path fell back to the cached list.
    retryAfter(path) {
      return waits.get(path) ?? null;
    },
    // [[path, { at, projects }]] for the snapshot.
    dump() {
      return [...cache].map(([path, { at, projects }]) => [path, { at, projects }]);
    },
    // A loaded list keeps its time: an old one is read again, and stays the fallback if that read fails.
    load(list) {
      for (const [path, { at, projects }] of list) cache.set(path, { at, projects });
    },
    forget(path) {
      cache.delete(path);
    },
    // Forces the next read; the old list stays as a fallback if that read fails.
    clear() {
      for (const hit of cache.values()) hit.at = -Infinity;
    },
  };
}

// Turns watches.json entries into lanes. A project watch is a lane as it is.
// A group watch gives a lane per project: ref = overrides[project] ?? group ref ?? default branch.
// Projects or subgroups in "excluded" and projects without a ref are left out.
export async function expandWatches(list, resolver) {
  const lanes = [];
  const groups = [];
  for (const w of list) {
    if (!w.group) {
      lanes.push(w);
      continue;
    }
    const excluded = w.excluded ?? [];
    const info = { id: w.id, path: w.group, count: 0, error: null, excluded };
    groups.push(info);
    let projects;
    try {
      projects = await resolver.projects(w.group);
      // The last list is in use, but a 429 still reports its wait, so the server pauses GitLab calls.
      const wait = resolver.retryAfter?.(w.group);
      if (wait) info.retryAfterSec = wait;
    } catch (e) {
      if (e instanceof GitlabAuthError) throw e;
      info.error = e.message;
      if (e.retryAfterSec) info.retryAfterSec = e.retryAfterSec;
      continue;
    }
    for (const p of projects) {
      // An excluded path is a project or a subgroup; a subgroup hides every project under it.
      if (excluded.some((x) => p.path === x || p.path.startsWith(`${x}/`))) continue;
      const ref = w.overrides?.[p.path] ?? w.ref ?? (p.defaultBranch ? { type: 'branch', name: p.defaultBranch } : null);
      if (!ref) continue;
      lanes.push({ id: memberId(w.id, p.path), project: p.path, ref, group: { id: w.id, path: w.group } });
      info.count += 1;
    }
  }
  return { lanes, groups };
}
