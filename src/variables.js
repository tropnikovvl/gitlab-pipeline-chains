import { GitlabNotFoundError, projectId } from './gitlab-client.js';

export const VARIABLE_TTL_MS = 3_600_000;
export const VARIABLE_READS_PER_REFRESH = 20;

// Parent namespaces of a project path, nearest first: a/b/c/app -> a/b/c, a/b, a.
function parents(project) {
  const parts = project.split('/');
  const out = [];
  for (let i = parts.length - 1; i > 0; i--) out.push(parts.slice(0, i).join('/'));
  return out;
}

// Finds the value of a CI/CD variable the way GitLab CI does: the project first, then each
// parent group from the nearest to the top. Every scope result is kept for ttlMs, also
// "not defined here" (404), "no access" (403) and "several environments without *" (409),
// so projects of one group share the group reads.
// One request may read at most its budget of scopes (readsPerRefresh for a full refresh); the rest
// resolve in later refreshes.
export function createVariableResolver({ client, now = Date.now, ttlMs = VARIABLE_TTL_MS, readsPerRefresh = VARIABLE_READS_PER_REFRESH }) {
  // scope#key -> { at, result: { value } | { missing: true } | { denied: true } }
  const cache = new Map();
  const inFlight = new Map();

  async function read(kind, path, key) {
    const url = `/${kind === 'project' ? 'projects' : 'groups'}/${projectId(path)}/variables/${encodeURIComponent(key)}`;
    try {
      const v = await client.rest(url);
      return { value: v?.value ?? null };
    } catch (e) {
      if (e instanceof GitlabNotFoundError) return { missing: true };
      if (e.status === 403) return { denied: true };
      // 409: the key is defined for several environments. CI uses the * scope for a job without one.
      if (e.status === 409) return readAnyScope(url);
      if (e.status === 429 || e.status === 401) throw e;
      return { failed: e.message };
    }
  }

  async function readAnyScope(url) {
    try {
      const v = await client.rest(url, { 'filter[environment_scope]': '*' });
      return { value: v?.value ?? null };
    } catch (e) {
      if (e instanceof GitlabNotFoundError) return { ambiguous: true };
      if (e.status === 403) return { denied: true };
      if (e.status === 429 || e.status === 401) throw e;
      return { failed: e.message };
    }
  }

  // One scope: from the cache, from a read in flight, or a new read if the budget allows it.
  // Returns undefined when the budget is spent.
  function scopeResult(kind, path, key, budget) {
    const id = `${kind}:${path}#${key}`;
    const hit = cache.get(id);
    if (hit && now() - hit.at < ttlMs) return hit.result;
    if (inFlight.has(id)) return inFlight.get(id);
    // With the budget spent, an expired value is still better than "pending". A later refresh reads it.
    if (budget.left <= 0) return hit ? hit.result : undefined;
    budget.left -= 1;
    const p = read(kind, path, key).then(
      (result) => {
        // A timeout or a 5xx is not kept: the next refresh reads the scope again.
        if (!result.failed) cache.set(id, { at: now(), result });
        return result;
      },
    ).finally(() => inFlight.delete(id));
    inFlight.set(id, p);
    return p;
  }

  return {
    // The read budget of one request: { left }. Each request (a full refresh, a lane refresh) has its
    // own, so requests that run at the same time do not change each other's. left = 0: cache only.
    budget(reads = readsPerRefresh) {
      return { left: reads };
    },

    // { value, scope } | null | { error } | { pending: true }. scope is 'project' or a group path.
    // null: no readable scope defines the key. Scopes the token cannot read (403) are skipped, so a
    // project without the right gets no line.
    // A 429 and a 401 are thrown, so the server's rate limit pause and auth error handle them.
    async resolve(project, key, budget = { left: readsPerRefresh }) {
      const scopes = [['project', project], ...parents(project).map((g) => ['group', g])];
      for (const [kind, path] of scopes) {
        const pending = scopeResult(kind, path, key, budget);
        if (pending === undefined) return { pending: true };
        const result = await pending;
        // A 403 is the usual answer to a Developer token: the next scope may still be readable.
        if (result.denied) continue;
        if (result.ambiguous) return { error: `${key} has several environment scopes and none is *` };
        if (result.failed) return { error: result.failed };
        if (result.missing) continue;
        return { value: result.value, scope: kind === 'project' ? 'project' : path };
      }
      return null;
    },
  };
}
