import { GitlabAuthError } from './gitlab-client.js';
import { lookupBranches } from './lookup.js';

// A lane with ref { type: 'active-branches', days, excluded? } becomes one lane per branch
// that had a pipeline in the last `days` days. Branches come and go on their own.

// Git ref names cannot contain a space, so it safely separates the base lane id and the branch.
export const branchLaneId = (baseId, branch) => `${baseId} ${branch}`;

export function parseBranchLaneId(id) {
  const i = id.indexOf(' ');
  return i < 0 ? null : { baseId: id.slice(0, i), branch: id.slice(i + 1) };
}

// Reads branches, their newest pipelines and the default branch of all projects in batched
// GraphQL queries, on every call. If a read fails, the last branch list of that project stays
// in use without start pipelines, except when the token is rejected.
// With preferLast, a project with a known list is not read again: it gets that list without
// start pipelines. The server uses it to find one lane and while GitLab answers 429.
export function createBranchResolver({ client, now = Date.now }) {
  const last = new Map();
  const cacheKey = (item) => `${item.project}#${item.days}`;
  const withoutStarts = (v) => ({ defaultBranch: v.defaultBranch, branches: v.branches.map(({ name }) => ({ name })) });
  return {
    // [[project#days, { defaultBranch, branches }]] for the snapshot.
    dump() {
      return [...last];
    },
    // Loaded lists are fallbacks and serve preferLast, like lists read in this run.
    load(list) {
      for (const [key, value] of list) last.set(key, value);
    },
    // items: [{ key, project, days }] -> Map<key, { defaultBranch, branches } | { error }>
    async read(items, { preferLast = false } = {}) {
      const out = new Map();
      const toRead = [];
      for (const item of items) {
        const prev = last.get(cacheKey(item));
        if (preferLast && prev) out.set(item.key, withoutStarts(prev));
        else toRead.push(item);
      }
      const found = toRead.length ? await lookupBranches(client, toRead, { now: now() }) : new Map();
      for (const item of toRead) {
        const value = found.get(item.key);
        if (value?.error) {
          if (value.error instanceof GitlabAuthError) throw value.error;
          // The last list stays, but a 429 still reports its wait, so the server pauses GitLab calls.
          const prev = last.get(cacheKey(item));
          const retryAfterSec = value.error.retryAfterSec;
          out.set(item.key, prev ? { ...withoutStarts(prev), ...(retryAfterSec ? { retryAfterSec } : {}) } : value);
          continue;
        }
        last.set(cacheKey(item), value);
        out.set(item.key, value);
      }
      return out;
    },
  };
}

// Replaces every active-branches lane with its branch lanes. Other lanes pass through.
// A branch lane carries `start`, its newest pipeline, so it needs no lookup of its own.
// branchSets describes each active-branches lane, so the page can draw its header even when empty.
export async function expandActiveBranches(lanes, resolver, options) {
  const active = lanes.filter((l) => l.ref?.type === 'active-branches');
  const found = active.length
    ? await resolver.read(active.map((l) => ({ key: l.id, project: l.project, days: l.ref.days })), options)
    : new Map();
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
    const value = found.get(lane.id);
    if (value.error) {
      set.error = value.error.message;
      if (value.error.retryAfterSec) set.retryAfterSec = value.error.retryAfterSec;
      continue;
    }
    const { defaultBranch, branches } = value;
    if (value.retryAfterSec) set.retryAfterSec = value.retryAfterSec;
    set.defaultBranch = defaultBranch;
    const excluded = lane.ref.excluded ?? [];
    // The default branch always comes first; the others keep the newest-first order.
    const ordered = [...branches].sort((a, b) => (b.name === defaultBranch) - (a.name === defaultBranch));
    for (const b of ordered) {
      if (excluded.includes(b.name)) continue;
      out.push({
        ...lane,
        id: branchLaneId(lane.id, b.name),
        ref: { type: 'branch', name: b.name },
        parent: { id: lane.id, project: lane.project, ref: lane.ref, defaultBranch, ...(lane.group ? { group: lane.group } : {}) },
        ...(b.iid ? { start: { iid: b.iid, status: b.status, updatedAt: b.updatedAt } } : {}),
      });
      set.count += 1;
    }
  }
  return { lanes: out, branchSets };
}
