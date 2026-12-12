import { GitlabError, GitlabNotFoundError, projectId } from './gitlab-client.js';
import { parseCloneUrl } from './gitlab-url.js';
import { lookupHeads, lookupShaPipelines } from './lookup.js';
import { ACTIVE_STATUSES, FINISHED_RECHECK_MS } from './chain.js';

// A clone job that has not run yet: no commit was cloned.
const NOT_STARTED = new Set(['created', 'manual', 'skipped', 'scheduled', 'pending', 'waiting_for_resource', 'preparing']);

// A 403 on the cloned project or a pipeline is kept this long, other failures FINISHED_RECHECK_MS.
export const DENIED_TTL_MS = 3_600_000;
// REST reads (pipeline variables, push events with their fallback) of one full refresh. The rest
// show "commit pending" and resolve in the next refreshes, so a first refresh of many deploy
// pipelines stays far from the 100 per minute limit.
export const CLONE_READS_PER_REFRESH = 20;

// Thrown when the REST budget of this refresh is spent.
class BudgetSpent extends Error {}

// A 429 and a 401 stop the whole refresh: the server pauses or shows the auth error.
const fatal = (e) => e?.status === 429 || e?.status === 401;

// The numeric id of a pipeline from its GraphQL id `gid://gitlab/Ci::Pipeline/123`.
const pipelineId = (node) => String(node.id ?? '').split('/').pop();

// The day after an ISO time, as YYYY-MM-DD: the `before` of the events API excludes its day.
const dayAfter = (iso) => new Date(Date.parse(iso) + 86_400_000).toISOString().slice(0, 10);

function pipelineNodes(roots) {
  const out = [];
  const walk = (n) => {
    // A clone child of the last refresh is replaced after attach; resolving it would waste reads.
    if (!n || n.viaClone) return;
    if (n.kind === 'pipeline') out.push(n);
    n.children?.forEach(walk);
  };
  roots.forEach(walk);
  return out;
}

// The matching job that started last: a manual job that never ran (deploy-review) does not hide
// the one that cloned (deploy). Without a started one, the first match ("not cloned yet").
// Without a pattern the whole pipeline stands for the clone job: it starts with the pipeline.
function cloneJob(node, pattern) {
  if (!pattern) return { startedAt: node.startedAt ?? null, status: node.startedAt ? 'running' : 'created' };
  const matches = (node.stages ?? []).flatMap((s) => s.jobs).filter((j) => !j.isTrigger && pattern.test(j.name));
  const started = matches.filter((j) => j.startedAt && !NOT_STARTED.has(j.status));
  if (!started.length) return matches[0] ?? null;
  return started.reduce((a, b) => (Date.parse(b.startedAt) > Date.parse(a.startedAt) ? b : a));
}

// The ref that `git clone -b <name>` took at `at`, from push events (newest first): the branch
// if it existed then, else the tag. undefined: no event of this name before `at`.
function refAt(events, name, at) {
  const before = events.filter((e) => e.push_data?.ref === name && Date.parse(e.created_at) <= Date.parse(at));
  if (!before.length) return undefined;
  for (const type of ['branch', 'tag']) {
    const last = before.find((e) => e.push_data.ref_type === type);
    if (last?.push_data.commit_to) return { sha: last.push_data.commit_to, refType: type, pushedAt: last.created_at, exact: true };
  }
  return null;
}

const KEEP = Symbol('keep the last uses');

// Finds which commit of a cloned repository a deploy pipeline used. The deploy job runs
// `git clone -b <branch> <URL>` inside a container, so GitLab does not link the two pipelines.
// The URL comes from a CI/CD variable, the branch from the tag or a pipeline variable. The commit
// is the head of the branch at the start of the clone job, from the push events of the cloned
// project. Without a push event it is the last commit by date, which a rebase can get wrong.
export function createCloneDeps({ client, variables, clone, gitlabUrl, now = Date.now }) {
  const pipelineVars = new Map(); // project#pipelineId -> { promise, expires }
  const commits = new Map(); // project#branch#startedAt -> { promise, expires }
  const shaPipelines = new Map(); // project#sha#ref -> { at, value: { iid, status, webUrl } | null }
  const heads = new Map(); // project#branch -> { at, head }

  // Keeps the promise, so lanes that show the same pipeline share one call. A result is kept for
  // the process. A failure is kept for a while, so a broken project does not cost calls on every
  // refresh: a 403 for DENIED_TTL_MS, others for FINISHED_RECHECK_MS. A 429 or a 401 is not kept.
  let budget = CLONE_READS_PER_REFRESH;

  function memo(map, key, load) {
    const hit = map.get(key);
    if (hit && (hit.expires === null || now() < hit.expires)) return hit.promise;
    if (budget <= 0) return Promise.reject(new BudgetSpent('commit pending'));
    budget -= 1;
    const entry = { promise: null, expires: null };
    entry.promise = load().catch((e) => {
      if (fatal(e)) map.delete(key);
      else entry.expires = now() + (e.status === 403 ? DENIED_TTL_MS : FINISHED_RECHECK_MS);
      throw e;
    });
    map.set(key, entry);
    return entry.promise;
  }

  const denied = (e, text) => (e?.status === 403 ? new GitlabError(text, 403) : e);

  function readPipelineVars(node) {
    return memo(pipelineVars, `${node.project}#${pipelineId(node)}`, async () => {
      try {
        const list = await client.rest(`/projects/${projectId(node.project)}/pipelines/${pipelineId(node)}/variables`);
        return Array.isArray(list) ? list : [];
      } catch (e) {
        if (e instanceof GitlabNotFoundError) return [];
        throw denied(e, `no access to the variables of ${node.project} pipeline ${pipelineId(node)}`);
      }
    });
  }

  // tagOnly: the pipeline variables are not read, so a job that has not run costs no call.
  async function branchOf(node, { tagOnly = false } = {}) {
    for (const name of clone.branchFrom) {
      if (name === 'CI_COMMIT_TAG') {
        if (node.tag) return node.ref;
        continue;
      }
      if (tagOnly) return null;
      const v = (await readPipelineVars(node)).find((x) => x.key === name)?.value;
      if (v) return v;
    }
    return null;
  }

  // The last commit of a ref by date, or null. A 404 means no such ref.
  async function lastCommit(project, query) {
    try {
      const list = await client.rest(`/projects/${projectId(project)}/repository/commits`, { ...query, per_page: 1 });
      return list?.[0] ?? null;
    } catch (e) {
      if (e instanceof GitlabNotFoundError) return null;
      throw e;
    }
  }

  // { sha, refType, pushedAt, committedAt, exact } | null (no such branch or tag at that time).
  function commitAt(project, branch, startedAt) {
    return memo(commits, `${project}#${branch}#${startedAt}`, async () => {
      try {
        const events = await client.rest(`/projects/${projectId(project)}/events`, { action: 'pushed', before: dayAfter(startedAt), per_page: 100 });
        const found = refAt(Array.isArray(events) ? events : [], branch, startedAt);
        if (found !== undefined) return found && { ...found, committedAt: null };
        // No push event in the newest 100: the last commit by date, the branch first, like git clone -b.
        const onBranch = await lastCommit(project, { ref_name: `refs/heads/${branch}`, until: startedAt });
        if (onBranch) return { sha: onBranch.id, refType: 'branch', pushedAt: null, committedAt: onBranch.committed_date ?? null, exact: false };
        const onTag = await lastCommit(project, { ref_name: `refs/tags/${branch}` });
        if (onTag) return { sha: onTag.id, refType: 'tag', pushedAt: null, committedAt: onTag.committed_date ?? null, exact: false };
        return null;
      } catch (e) {
        if (e instanceof GitlabNotFoundError) throw new GitlabNotFoundError(`${project} is not found or not visible to the token`);
        throw denied(e, `no access to ${project}`);
      }
    });
  }

  // The first part of a dep: everything that needs per-node REST calls.
  async function resolveNode(node) {
    const job = cloneJob(node, clone.jobPattern);
    if (!job) return null;
    const v = await variables.resolve(node.project, clone.variable);
    if (v === null) return null;
    const dep = {
      project: null, branch: null, refType: null, sha: null, exact: false, pushedAt: null, committedAt: null,
      commitUrl: null, pipeline: null, changedAfter: false, checkError: null, problem: null,
    };
    if (v.pending) return { ...dep, problem: 'variable pending' };
    if (v.error) return { ...dep, problem: v.error };
    dep.project = parseCloneUrl(v.value, gitlabUrl);
    if (!dep.project) return { ...dep, problem: `${clone.variable} is not a link to ${new URL(gitlabUrl).host}` };
    try {
      if (!job.startedAt || NOT_STARTED.has(job.status)) {
        return { ...dep, branch: await branchOf(node, { tagOnly: true }), problem: 'not cloned yet' };
      }
      dep.branch = await branchOf(node);
      if (!dep.branch) return { ...dep, problem: 'branch unknown' };
      const c = await commitAt(dep.project, dep.branch, job.startedAt);
      if (!c) return { ...dep, problem: 'branch not found' };
      return { ...dep, ...c, commitUrl: `${gitlabUrl}/${dep.project}/-/commit/${c.sha}` };
    } catch (e) {
      if (fatal(e)) throw e;
      // BudgetSpent: 'commit pending'.
      return { ...dep, problem: e.message };
    }
  }

  // The second part: one heads query and one sha pipeline query for all deps with a commit.
  // Only a branch can move on; a tag has no head to check. Throws a 429 or a 401.
  // offline: no query, only the caches (a 429 pause or the RESERVE saving mode).
  async function finish(deps, force, offline) {
    const withSha = deps.filter((d) => d && d !== KEEP && d.sha);
    const headItems = new Map();
    const shaItems = new Map();
    for (const d of withSha) {
      const hk = `${d.project}#${d.branch}`;
      const h = heads.get(hk);
      if (offline) continue;
      if (d.refType === 'branch' && (force || !h || now() - h.at >= FINISHED_RECHECK_MS)) {
        headItems.set(hk, { key: hk, project: d.project, branch: d.branch });
      }
      const sk = `${d.project}#${d.sha}#${d.branch}`;
      // A running pipeline is read on every refresh. "No pipeline" is asked again after
      // FINISHED_RECHECK_MS, because the pipeline of the commit can start later.
      const p = shaPipelines.get(sk);
      const stale = p && (p.value ? ACTIVE_STATUSES.has(p.value.status) : now() - p.at >= FINISHED_RECHECK_MS);
      if (force || !p || stale) shaItems.set(sk, { key: sk, project: d.project, sha: d.sha, ref: d.branch });
    }
    const [headResults, shaResults] = await Promise.all([
      headItems.size ? lookupHeads(client, [...headItems.values()]) : new Map(),
      shaItems.size ? lookupShaPipelines(client, [...shaItems.values()]) : new Map(),
    ]);
    const failed = new Map(); // key -> error message of a lookup that failed this time
    let thrown = null;
    for (const [results, store] of [
      [headResults, (k, v) => heads.set(k, { at: now(), head: v })],
      [shaResults, (k, v) => shaPipelines.set(k, { at: now(), value: v ? { iid: v.iid, status: v.status, webUrl: v.webPath ? gitlabUrl + v.webPath : null } : null })],
    ]) {
      for (const [k, v] of results) {
        if (v?.error) {
          if (fatal(v.error)) thrown ??= v.error;
          failed.set(k, v.error.message);
        } else store(k, v);
      }
    }
    for (const d of withSha) {
      const hk = `${d.project}#${d.branch}`;
      const sk = `${d.project}#${d.sha}#${d.branch}`;
      const head = heads.get(hk)?.head;
      d.changedAfter = Boolean(d.refType === 'branch' && head && head.sha !== d.sha);
      d.pipeline = shaPipelines.get(sk)?.value ?? null;
      // A failure with no earlier answer: the page must not say "no pipeline" or hide the mark.
      if ((failed.has(hk) && !heads.has(hk)) || (failed.has(sk) && !shaPipelines.has(sk))) {
        d.checkError = failed.get(hk) ?? failed.get(sk);
      }
    }
    if (thrown) throw thrown;
  }

  return {
    // Each full refresh may read CLONE_READS_PER_REFRESH times; reads = 0 uses only the caches.
    startRefresh(reads = CLONE_READS_PER_REFRESH) {
      budget = reads;
    },

    // A lane refresh reads its own few pipelines even after a full refresh spent the budget.
    ensureBudget(reads) {
      budget = Math.max(budget, reads);
    },

    // Sets node.uses on every pipeline node of one chain tree or of an array of trees.
    // A 429 or a 401 is thrown after the other nodes got their deps. A node whose own
    // resolution hit it keeps its last uses.
    // offline: no GitLab call at all; nodes get what the caches know.
    async attach(roots, { force = false, offline = false } = {}) {
      const nodes = pipelineNodes(Array.isArray(roots) ? roots : [roots]);
      let thrown = null;
      const deps = await Promise.all(nodes.map((n) => resolveNode(n).catch((e) => {
        thrown ??= e;
        return KEEP;
      })));
      try {
        await finish(deps, force, offline);
      } catch (e) {
        thrown ??= e;
      }
      nodes.forEach((n, i) => {
        if (deps[i] === KEEP) return;
        if (deps[i]) n.uses = [deps[i]];
        else delete n.uses;
      });
      if (thrown) throw thrown;
    },
  };
}
