import { projectId, GitlabAuthError } from './gitlab-client.js';

// A lane with ref { type: 'active-branches', days, excluded? } becomes one lane per branch
// that had a pipeline in the last `days` days. Branches come and go on their own.

const DEFAULT_TTL_MS = 30_000;

// Git ref names cannot contain a space, so it safely separates the base lane id and the branch.
export const branchLaneId = (baseId, branch) => `${baseId} ${branch}`;

export function parseBranchLaneId(id) {
  const i = id.indexOf(' ');
  return i < 0 ? null : { baseId: id.slice(0, i), branch: id.slice(i + 1) };
}

// Reads the branches with recent pipelines of a project and keeps the list for ttlMs.
export function createBranchResolver({ client, ttlMs = DEFAULT_TTL_MS, now = Date.now }) {
  const cache = new Map();
  // The default branch rarely changes; it is read once per project and kept for the process.
  const defaults = new Map();
  return {
    async defaultBranch(project) {
      if (!defaults.has(project)) {
        defaults.set(project, client.rest(`/projects/${projectId(project)}`)
          .then((p) => p.default_branch ?? null)
          .catch((e) => { defaults.delete(project); throw e; }));
      }
      return defaults.get(project);
    },
    async branches(project, days) {
      const key = `${project}#${days}`;
      const hit = cache.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.branches;
      let list;
      try {
        // scope=branches returns the newest pipeline of each branch.
        list = await client.rest(`/projects/${projectId(project)}/pipelines`, {
          scope: 'branches',
          updated_after: new Date(now() - days * 86_400_000).toISOString(),
          order_by: 'updated_at',
          sort: 'desc',
          per_page: 100,
        });
      } catch (e) {
        // A failed read keeps the last list, except when the token is rejected.
        if (hit && !(e instanceof GitlabAuthError)) return hit.branches;
        throw e;
      }
      const branches = list.map((p) => p.ref);
      cache.set(key, { at: now(), branches });
      return branches;
    },
    // Forces the next read; the old list stays as a fallback if that read fails.
    clear() {
      for (const hit of cache.values()) hit.at = -Infinity;
    },
  };
}

// Replaces every active-branches lane with its branch lanes. Other lanes pass through.
// branchSets describes each active-branches lane, so the page can draw its header even when empty.
export async function expandActiveBranches(lanes, resolver) {
  const out = [];
  const branchSets = [];
  for (const lane of lanes) {
    if (lane.ref?.type !== 'active-branches') {
      out.push(lane);
      continue;
    }
    const set = { id: lane.id, project: lane.project, ref: lane.ref, count: 0, error: null };
    if (lane.group) set.group = lane.group;
    branchSets.push(set);
    let branches;
    let defaultBranch;
    try {
      [branches, defaultBranch] = await Promise.all([
        resolver.branches(lane.project, lane.ref.days),
        resolver.defaultBranch(lane.project),
      ]);
    } catch (e) {
      if (e instanceof GitlabAuthError) throw e;
      set.error = e.message;
      if (e.retryAfterSec) set.retryAfterSec = e.retryAfterSec;
      continue;
    }
    set.defaultBranch = defaultBranch;
    const excluded = lane.ref.excluded ?? [];
    // The default branch always comes first; the others keep the newest-first order of GitLab.
    const ordered = [...branches].sort((a, b) => (b === defaultBranch) - (a === defaultBranch));
    for (const branch of ordered) {
      if (excluded.includes(branch)) continue;
      out.push({
        ...lane,
        id: branchLaneId(lane.id, branch),
        ref: { type: 'branch', name: branch },
        parent: { id: lane.id, project: lane.project, ref: lane.ref, defaultBranch, ...(lane.group ? { group: lane.group } : {}) },
      });
      set.count += 1;
    }
  }
  return { lanes: out, branchSets };
}
