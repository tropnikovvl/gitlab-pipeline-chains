import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readWatches, writeWatches, validateRef } from './watches.js';
import { parseGitlabUrl } from './gitlab-url.js';
import { projectId, GitlabError, GitlabAuthError, GitlabNotFoundError } from './gitlab-client.js';
import { createTagNames } from './latest-pipeline.js';
import { lookupStarts } from './lookup.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createVariableResolver } from './variables.js';
import { createCloneDeps, CLONE_READS_PER_REFRESH } from './clone-deps.js';
import { buildChain, createPipelineSource, chainRefs, normalizePipeline, setCloneChildren, ACTIVE_STATUSES, FINISHED_RECHECK_MS } from './chain.js';
import { createPipelineCache } from './pipeline-cache.js';
import { createGroupResolver, expandWatches, parseMemberId } from './groups.js';
import { createBranchResolver, expandActiveBranches } from './branches.js';
import { silentLogger } from './log.js';
import { writeSnapshot, SNAPSHOT_VERSION } from './snapshot.js';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/layout.js': ['layout.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const AUTH_MESSAGE = 'The token is invalid or lacks the read_api scope';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Request body is not JSON');
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// "localhost:3000" -> "localhost", "[::1]:3000" -> "[::1]".
const hostName = (host = '') => host.replace(/:\d+$/, '').toLowerCase();

const RATE_LIMIT_MESSAGE = 'GitLab rate limit reached, waiting before the next request';

// With fewer GitLab requests left than this, finished lanes wait until RateLimit-Reset.
const RESERVE = 20;
// Reads that a lane refresh may make for its deploy nodes: variable scopes (a project and a few
// parent groups), and pipeline variables and push events.
const LANE_VARIABLE_READS = 10;
// A pause extended by less than this writes no new log line.
const PAUSE_LOG_STEP_MS = 1000;
// True when no pipeline or trigger of the chain can still change on its own.
function isFinished(node) {
  if (ACTIVE_STATUSES.has(node.status)) return false;
  return (node.children ?? []).every(isFinished);
}

// Counts the GitLab calls of one response, also when other responses run at the same time:
// every call adds 1 to the counter of the response it runs for.
const requestScope = new AsyncLocalStorage();

function countingClient(client) {
  const counted = { ...client };
  for (const name of ['rest', 'restPage', 'graphql', 'graphqlPartial']) {
    if (typeof client[name] !== 'function') continue;
    counted[name] = (...args) => {
      const scope = requestScope.getStore();
      if (scope) scope.requests += 1;
      return client[name](...args);
    };
  }
  return counted;
}

// Runs fn and returns [its result, the GitLab calls it made].
async function countRequests(fn) {
  const scope = { requests: 0 };
  const result = await requestScope.run(scope, fn);
  return [result, scope.requests];
}

// snapshot: the state of the last run from readSnapshot, or null. snapshotPath: where each newest
// full refresh writes it, or null for no write.
export function createApp({ config, client: rawClient, publicDir, cacheMs = 20_000, groupTtlMs, now = Date.now, expose, log = silentLogger, snapshot = null, snapshotPath = null }) {
  const { watchesPath, gitlabUrl } = config;
  const client = countingClient(rawClient);
  const groupResolver = createGroupResolver({ client, ttlMs: groupTtlMs, now });

  // Lanes from watches.json: project watches as they are, group watches expanded to their projects.
  const branchResolver = createBranchResolver({ client, now });
  const tagNames = createTagNames({ client, now });
  // Full pipelines by updatedAt, shared by all refreshes: an unchanged pipeline is not loaded again.
  const pipelineCache = createPipelineCache({ now });
  // Clone dependencies are on only with CLONE_URL_VARIABLE set and a clone job pattern.
  const variables = config.clone?.variable && config.clone?.jobPattern ? createVariableResolver({ client, now }) : null;
  const cloneDeps = variables ? createCloneDeps({ client, variables, clone: config.clone, gitlabUrl, now }) : null;

  // Lanes from watches.json: groups expand to their projects, active-branches lanes to their branches.
  // preferLast reuses known branch lists, so finding one lane or a 429 pause asks GitLab nothing new.
  // timing, if given, gets the ms of the group and the branch stages.
  async function readLanes({ preferLast = false, timing = null } = {}) {
    let t = performance.now();
    const { lanes, groups } = await expandWatches(await readWatches(watchesPath), groupResolver);
    if (timing) timing.groups = performance.now() - t;
    t = performance.now();
    const { lanes: expanded, branchSets } = await expandActiveBranches(lanes, branchResolver, {
      preferLast: preferLast || now() < blockedUntil,
    });
    if (timing) timing.branches = performance.now() - t;
    return { lanes: expanded, groups, branchSets };
  }

  async function findLane(id) {
    const { lanes, branchSets } = await readLanes({ preferLast: true });
    // An active-branches lane is not a lane itself after expansion; its branch set stands for it.
    const lane = lanes.find((l) => l.id === id) ?? branchSets.find((b) => b.id === id);
    if (!lane) throw new HttpError(404, 'Watch not found');
    return lane;
  }

  // Returns [{ project, ref }] for a pipeline or project link, [{ group, ref }] for a group link.
  // ref is null for a project without a default branch.
  async function resolveTargets(parsed, ref) {
    const encoded = projectId(parsed.project);
    if (parsed.pipelineId) {
      if (ref) return [{ project: parsed.project, ref }];
      const p = await client.rest(`/projects/${encoded}/pipelines/${parsed.pipelineId}`);
      return [{ project: parsed.project, ref: p.tag ? { type: 'latest-tag' } : { type: 'branch', name: p.ref } }];
    }
    const fromProject = (p) => ({
      project: p.path_with_namespace ?? parsed.project,
      ref: ref ?? (p.default_branch ? { type: 'branch', name: p.default_branch } : null),
    });
    try {
      return [fromProject(await client.rest(`/projects/${encoded}`))];
    } catch (e) {
      if (!(e instanceof GitlabNotFoundError)) throw e;
    }
    let group;
    try {
      group = await client.rest(`/groups/${encoded}`);
    } catch (e) {
      if (e instanceof GitlabNotFoundError) {
        throw new HttpError(400, `No project or group "${parsed.project}" is visible to the token`);
      }
      throw e;
    }
    return [{ group: group.full_path ?? parsed.project, ref }];
  }

  async function addWatch(req, res) {
    const body = await readBody(req);
    let parsed;
    try {
      parsed = parseGitlabUrl(String(body.url ?? ''), gitlabUrl);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    if (body.ref !== undefined && body.ref !== null) {
      const problem = validateRef(body.ref);
      if (problem) throw new HttpError(400, `Request ${problem}`);
    }
    const targets = await resolveTargets(parsed, body.ref ?? null);
    const list = await readWatches(watchesPath);
    const same = (a, b) => a.project === b.project && JSON.stringify(a.ref) === JSON.stringify(b.ref);
    const added = [];
    const skipped = [];
    for (const t of targets) {
      if (t.group) {
        if (list.some((w) => w.group === t.group)) {
          skipped.push(t.group);
          continue;
        }
        const watch = { id: randomUUID().slice(0, 8), group: t.group, ...(t.ref ? { ref: t.ref } : {}) };
        list.push(watch);
        added.push(watch);
        continue;
      }
      if (!t.ref || list.some((w) => same(w, t))) {
        skipped.push(t.project);
        continue;
      }
      const watch = { id: randomUUID().slice(0, 8), project: t.project, ref: t.ref };
      list.push(watch);
      added.push(watch);
    }
    if (added.length) {
      await writeWatches(watchesPath, list);
      invalidate();
      for (const w of added) log.info('watches changed', { action: 'add', id: w.id, added: added.length, skipped: skipped.length });
    }
    sendJson(res, added.length ? 201 : 200, { added, skipped });
  }

  const REF_LIST_SIZE = 50;

  async function findWatch(id) {
    const list = await readWatches(watchesPath);
    const watch = list.find((w) => w.id === id);
    if (!watch) throw new HttpError(404, 'Watch not found');
    return { list, watch };
  }

  // Branches and tags of the watched project for the ref picker. Tags come newest first.
  async function listRefs(res, id, search) {
    const watch = await findLane(id);
    const base = `/projects/${projectId(watch.project)}/repository`;
    const query = { per_page: REF_LIST_SIZE, search: search || undefined };
    const [branches, tags] = await Promise.all([
      client.rest(`${base}/branches`, query),
      client.rest(`${base}/tags`, { ...query, order_by: 'updated', sort: 'desc' }),
    ]);
    sendJson(res, 200, {
      branches: branches.map((b) => b.name),
      tags: tags.map((t) => t.name),
      defaultBranch: branches.find((b) => b.default)?.name ?? null,
    });
  }

  async function changeRef(req, res, id) {
    const body = await readBody(req);
    const problem = validateRef(body.ref);
    if (problem) throw new HttpError(400, `Request ${problem}`);
    const { type, name, days, excluded } = body.ref;
    let ref;
    if (type === 'latest-tag') ref = { type };
    else if (type === 'active-branches') ref = { type, days, ...(excluded?.length ? { excluded } : {}) };
    else ref = { type, name };
    const member = parseMemberId(id);
    const { list, watch } = await findWatch(member ? member.groupId : id);
    if (member) watch.overrides = { ...watch.overrides, [member.project]: ref };
    else watch.ref = ref;
    await writeWatches(watchesPath, list);
    lastGood.delete(id);
    invalidate();
    log.info('watches changed', { action: 'ref', id });
    sendJson(res, 200, member ? { ...watch, id, project: member.project, ref } : watch);
  }

  // Brings back a project or subgroup that a member delete hid.
  async function showHidden(res, id) {
    const member = parseMemberId(id);
    if (!member) throw new HttpError(404, 'Not a hidden project or subgroup');
    const { list, watch } = await findWatch(member.groupId);
    if (!watch.excluded?.includes(member.project)) throw new HttpError(404, 'Not a hidden project or subgroup');
    watch.excluded = watch.excluded.filter((p) => p !== member.project);
    await writeWatches(watchesPath, list);
    invalidate();
    log.info('watches changed', { action: 'show', id });
    sendJson(res, 204);
  }

  async function deleteWatch(res, id) {
    const member = parseMemberId(id);
    if (member) {
      const { list, watch } = await findWatch(member.groupId);
      watch.excluded = [...new Set([...(watch.excluded ?? []), member.project])];
      await writeWatches(watchesPath, list);
      invalidate();
      log.info('watches changed', { action: 'remove', id });
      return sendJson(res, 204);
    }
    const list = await readWatches(watchesPath);
    const rest = list.filter((w) => w.id !== id);
    if (rest.length === list.length) throw new HttpError(404, 'Watch not found');
    await writeWatches(watchesPath, rest);
    invalidate();
    log.info('watches changed', { action: 'remove', id });
    sendJson(res, 204);
  }

  // State shared by all browser tabs: one refresh at a time, its result kept for cacheMs,
  // the last good entry of every watch, and a pause after GitLab answers 429.
  let cached = null;
  let blockedUntil = 0;
  const lastGood = new Map();
  // Each full refresh gets a number. Only the newest one writes lane state, so an older refresh
  // that ends later (after fresh=1 or a ref change) cannot overwrite newer data.
  let generation = 0;
  // Per lane: { startIid, startUpdatedAt, checkedAt, finished } of the last full build.
  const checks = new Map();

  const invalidate = () => { cached = null; };

  // The snapshot of the last run fills the state, so the first refresh reuses finished chains and
  // pipelines, and answers the page until the first full refresh ends.
  let snapshotAnswer = null;
  if (snapshot) {
    pipelineCache.load(snapshot.pipelines ?? []);
    groupResolver.load(snapshot.groupLists ?? []);
    branchResolver.load(snapshot.branchLists ?? []);
    for (const entry of snapshot.result.entries) {
      if (entry.chain && !entry.error) lastGood.set(entry.watch.id, { ...entry, stale: false });
    }
    for (const [id, check] of snapshot.checks ?? []) checks.set(id, check);
    snapshotAnswer = {
      ...snapshot.result, gitlabUrl, rateLimitedUntil: null, snapshotAt: snapshot.savedAt, stats: { gitlabRequests: 0 },
    };
    log.info('snapshot loaded', { lanes: snapshot.result.entries.length, ageSec: Math.round((now() - snapshot.savedAt) / 1000) });
  }

  // Snapshot writes run one after another, so the last one written has the newest data.
  let snapshotWrite = Promise.resolve();
  let snapshotWrites = 0;
  // The state text of the last write, without savedAt: an unchanged state is not written again,
  // so a tab left open does not rewrite megabytes every CACHE_SEC.
  let lastSaved = null;
  function saveSnapshot(result) {
    if (!snapshotPath) return;
    const state = {
      result: { entries: result.entries, groups: result.groups, branchSets: result.branchSets },
      checks: [...checks], pipelines: pipelineCache.dump(), groupLists: groupResolver.dump(), branchLists: branchResolver.dump(),
    };
    const text = JSON.stringify(state);
    if (text === lastSaved) return;
    lastSaved = text;
    const data = { version: SNAPSHOT_VERSION, savedAt: now(), gitlabUrl, ...state };
    snapshotWrite = snapshotWrite.then(async () => {
      try {
        await writeSnapshot(snapshotPath, data);
        snapshotWrites += 1;
      } catch (e) {
        // The next refresh tries again, also with the same state.
        if (lastSaved === text) lastSaved = null;
        log.warn('snapshot write failed', { err: e, path: snapshotPath });
      }
    });
  }

  // Log state: lines come when a state changes, not on every refresh.
  // laneErrors: lane id -> the error text last written for it.
  const laneErrors = new Map();
  let paused = false;
  let saving = false;
  let authFailed = false;

  // Starts or extends the pause after a 429. A shorter Retry-After inside a pause changes nothing.
  // 429s that land a few ms apart extend the end by those ms: only a start or an extension of
  // PAUSE_LOG_STEP_MS or more gets a line.
  function pauseUntil(untilMs, retryAfterSec) {
    if (untilMs <= blockedUntil) return;
    const running = now() < blockedUntil;
    const step = untilMs - blockedUntil;
    blockedUntil = untilMs;
    paused = true;
    if (!running || step >= PAUSE_LOG_STEP_MS) log.warn('rate limit pause', { until: new Date(untilMs).toISOString(), retryAfterSec });
  }

  // One synchronous loop, so two requests that end together cannot write the same text twice.
  function logLaneErrors(entries) {
    for (const e of entries) {
      const id = e.watch.id;
      const error = e.error ?? e.staleError;
      if (error) {
        if (laneErrors.get(id) === error) continue;
        laneErrors.set(id, error);
        log.warn('lane error', { lane: id, project: e.watch.project, err: error, stale: e.stale });
      } else if (laneErrors.has(id)) {
        laneErrors.delete(id);
        log.info('lane ok', { lane: id, project: e.watch.project });
      }
    }
  }

  function fromLastGood({ start: _, ...watch }, error) {
    const prev = lastGood.get(watch.id);
    if (prev) {
      const entry = { ...prev, watch, stale: true };
      // The cause of old data goes to the log only: non-enumerable, so the page JSON does not
      // get it. A rate limit pause has its own log line.
      if (error && error !== RATE_LIMIT_MESSAGE) Object.defineProperty(entry, 'staleError', { value: error });
      return entry;
    }
    return { watch, chain: null, error, viaTriggerToken: false, stale: false };
  }

  // Finds the start pipeline of every lane: Map<lane id, { iid, status, updatedAt } | null | { error }>.
  // A latest-tag lane reads its tag name first. Branch and tag lanes go into batched lookups.
  async function findStarts(lanes) {
    const starts = new Map();
    const items = [];
    await Promise.all(lanes.map(async (lane) => {
      // A branch lane of an active-branches lane already knows its start pipeline.
      if (lane.start) return starts.set(lane.id, lane.start);
      let ref = lane.ref;
      if (ref.type === 'latest-tag') {
        try {
          const name = await tagNames.get(lane.project);
          if (name === null) return starts.set(lane.id, null);
          ref = { type: 'tag', name };
        } catch (e) {
          return starts.set(lane.id, { error: e });
        }
      }
      items.push({ key: lane.id, project: lane.project, ref });
    }));
    for (const [k, v] of await lookupStarts(client, items)) starts.set(k, v);
    return starts;
  }

  // force: the lane refresh button and fresh=1 skip the reuse of a finished chain.
  // gen: the number of the full refresh, or null for a lane refresh, which always writes.
  async function chainFor(lane, found, shared, { force = false, gen = null } = {}) {
    const current = () => gen === null || gen === generation;
    const { start: _, ...watch } = lane;
    try {
      if (found?.error) throw found.error;
      if (!found) return { watch, chain: null, error: null, empty: true, viaTriggerToken: false, stale: false };
      const check = checks.get(watch.id);
      const prev = lastGood.get(watch.id);
      if (!force && prev && check?.finished && check.startIid === found.iid && check.startUpdatedAt === found.updatedAt
        && now() - check.checkedAt < FINISHED_RECHECK_MS) {
        return { ...prev, watch };
      }
      const start = { project: watch.project, iid: found.iid, updatedAt: found.updatedAt };
      // The last chain is worth probing only if it grew from the same start pipeline.
      const known = check?.startIid === found.iid ? chainRefs(prev?.chain) : [];
      const { root, viaTriggerToken } = await buildChain(client, start, gitlabUrl, shared, { known });
      const entry = { watch, chain: root, error: null, viaTriggerToken, stale: false };
      if (!current()) return entry;
      lastGood.set(watch.id, entry);
      checks.set(watch.id, { startIid: found.iid, startUpdatedAt: found.updatedAt, checkedAt: now(), finished: isFinished(root) });
      return entry;
    } catch (e) {
      if (e instanceof GitlabAuthError) throw e;
      if (e instanceof GitlabError && e.status === 429) {
        pauseUntil(now() + (e.retryAfterSec ?? 60) * 1000, e.retryAfterSec ?? 60);
        return fromLastGood(watch, RATE_LIMIT_MESSAGE);
      }
      // A failed GitLab call (timeout, 5xx) can fail a whole batch of lanes: they keep their last chain.
      if (e instanceof GitlabError && !(e instanceof GitlabNotFoundError)) return fromLastGood(watch, e.message);
      return { watch, chain: null, error: e.message, viaTriggerToken: false, stale: false };
    }
  }

  // Lookup errors stay with their lanes; a 429 or a rejected token of the lookup query reaches chainFor too.
  async function buildEntries(lanes, shared, options, timing = null) {
    let t = performance.now();
    const starts = await findStarts(lanes);
    if (timing) timing.lookup = performance.now() - t;
    t = performance.now();
    const entries = await Promise.all(lanes.map((w) => chainFor(w, starts.get(w.id), shared, options)));
    if (timing) timing.chains = performance.now() - t;
    t = performance.now();
    await attachDeps(entries, options.force, shared, options.budgets, options.previous);
    if (timing) timing.deps = performance.now() - t;
    return entries;
  }

  // True near the rate limit: only running lanes and lanes without a chain are built.
  function savingRequests() {
    const { remaining, resetAt } = client.stats();
    return remaining !== null && remaining !== undefined && remaining < RESERVE && resetAt && now() < resetAt;
  }

  // Sets `uses` on the pipeline nodes of every built chain, a reused one too: its deps are cached,
  // and a dep that waited for the read budget resolves now. Old data keeps its last deps.
  // During a 429 pause or near the rate limit, the deps come from the caches only, so a chain
  // that was rebuilt in this refresh still shows them. An error never fails a lane; a 429 starts the pause.
  // budgets: the read budgets of this request, so a lane refresh and a full refresh that run at
  // the same time do not change each other's.
  // previous: the uses of the last chains by project#iid; a dep that waits for the read budget keeps them.
  async function attachDeps(entries, force, source, budgets = newBudgets(LANE_VARIABLE_READS), previous = null) {
    if (!cloneDeps) return;
    const offline = now() < blockedUntil || savingRequests();
    const roots = entries.filter((e) => e.chain && !e.stale).map((e) => e.chain);
    const pause = (e) => {
      if (e instanceof GitlabAuthError) throw e;
      if (e instanceof GitlabError && e.status === 429) pauseUntil(now() + (e.retryAfterSec ?? 60) * 1000, e.retryAfterSec ?? 60);
    };
    try {
      await cloneDeps.attach(roots, { force, offline, budget: budgets.reads, variableBudget: budgets.variables, previous });
    } catch (e) {
      pause(e);
    }
    await attachCloneNodes(roots, source, { force, offline: offline || now() < blockedUntil }, pause);
  }

  // The pipeline of each cloned commit becomes a child of the deploy node, drawn with a clone arrow.
  // It loads through the shared source, like a triggered pipeline, but its own triggers are not
  // followed. Offline, only a pipeline already in the cache is drawn. A finished one is taken from
  // the cache without a probe for FINISHED_RECHECK_MS, like a reused finished chain.
  async function attachCloneNodes(roots, source, { force, offline }, pause) {
    const nodes = [];
    const walk = (n) => {
      if (!n || n.viaClone) return;
      if (n.kind === 'pipeline') nodes.push(n);
      n.children?.forEach(walk);
    };
    roots.forEach(walk);
    await Promise.all(nodes.map(async (node) => {
      const clones = [];
      await Promise.all((node.uses ?? []).map(async (dep, useIndex) => {
        if (!dep.project || !dep.pipeline) return;
        const ref = { project: dep.project, iid: String(dep.pipeline.iid) };
        const key = `${ref.project}#${ref.iid}`;
        const hit = pipelineCache.get(key);
        const fresh = hit && !ACTIVE_STATUSES.has(String(hit.raw.status).toLowerCase())
          && now() - (cloneChecks.get(key) ?? -Infinity) < FINISHED_RECHECK_MS;
        let raw = null;
        try {
          if (offline || (fresh && !force)) raw = hit?.raw ?? null;
          else {
            raw = await source.get(ref);
            cloneChecks.set(key, now());
          }
        } catch (e) {
          pause(e);
        }
        if (!raw) return;
        // The node shows what git clone took (ref, commit, ⚠): its pipeline may have run on another ref.
        const { pipeline: _, ...cloned } = dep;
        clones.push({ node: { ...normalizePipeline(raw, gitlabUrl).node, cloned }, useIndex });
      }));
      clones.sort((a, b) => a.useIndex - b.useIndex);
      setCloneChildren(node, clones);
    }));
  }

  // project#iid -> uses of the pipeline nodes in the last chains of these lane ids (from the
  // startup snapshot after a restart), read before the refresh replaces them.
  function previousUses(ids) {
    const out = new Map();
    const walk = (n) => {
      if (!n || n.viaClone) return;
      if (n.kind === 'pipeline' && n.uses) out.set(`${n.project}#${n.iid}`, n.uses);
      n.children?.forEach(walk);
    };
    for (const id of ids) walk(lastGood.get(id)?.chain);
    return out;
  }

  // Read budgets of one request: variable scopes and REST calls of the deps stage.
  const newBudgets = (reads) => ({ variables: variables?.budget(reads) ?? null, reads: { left: reads } });

  // project#iid of a clone child -> when it was last checked against GitLab.
  const cloneChecks = new Map();

  const newSource = (force = false) => createPipelineSource({ client, cache: pipelineCache, force });

  // stats.ms: the time of each stage, so a slow refresh shows where the time goes.
  async function computeChains({ force = false } = {}) {
    const timing = { groups: 0, branches: 0, lookup: 0, chains: 0, deps: 0, total: 0 };
    const t = performance.now();
    // Each full refresh may read a limited number of CI/CD variables, pipelines and push events.
    const budgets = newBudgets(CLONE_READS_PER_REFRESH);
    const meta = {};
    const [result, requests] = await countRequests(() => buildAll(force, timing, budgets, meta));
    timing.total = performance.now() - t;
    const ms = Object.fromEntries(Object.entries(timing).map(([k, v]) => [k, Math.round(v)]));
    // Only a current refresh that reached GitLab shows that the token works again.
    if (requests > 0 && meta.gen === generation) authFailed = false;
    const { remaining, resetAt } = client.stats();
    log.info('refresh', {
      gen: meta.gen, fresh: force, lanes: result.entries.length,
      errors: result.entries.filter((e) => e.error).length, stale: result.entries.filter((e) => e.stale).length,
      requests, ms: ms.total, lookupMs: ms.lookup, chainsMs: ms.chains, depsMs: ms.deps,
      remaining: remaining ?? undefined, resetAt: resetAt ? new Date(resetAt).toISOString() : undefined,
    });
    // gitlabUrl: the page links project names to their GitLab pages.
    return { ...result, gitlabUrl, stats: { gitlabRequests: requests, ms } };
  }

  async function buildAll(force, timing, budgets, meta = {}) {
    generation += 1;
    const gen = generation;
    meta.gen = gen;
    if (paused && now() >= blockedUntil) {
      paused = false;
      log.info('rate limit pause over');
    }
    const { lanes: list, groups, branchSets } = await readLanes({ timing });
    for (const g of [...groups, ...branchSets]) {
      if (g.retryAfterSec) pauseUntil(now() + g.retryAfterSec * 1000, g.retryAfterSec);
    }
    let entries;
    if (now() < blockedUntil) {
      entries = list.map((w) => fromLastGood(w, RATE_LIMIT_MESSAGE));
    } else {
      const nowSaving = savingRequests();
      if (nowSaving !== saving) {
        saving = nowSaving;
        const { remaining, resetAt } = client.stats();
        if (saving) log.warn('saving requests', { remaining, resetAt: resetAt ? new Date(resetAt).toISOString() : undefined });
        else log.info('saving requests over', { remaining: remaining ?? undefined });
      }
      const waits = (w) => nowSaving && checks.get(w.id)?.finished && lastGood.has(w.id);
      const toBuild = list.filter((w) => !waits(w));
      const previous = cloneDeps ? previousUses(toBuild.map((w) => w.id)) : null;
      const built = await buildEntries(toBuild, newSource(force), { force, gen, budgets, previous }, timing);
      const byId = new Map(built.map((e) => [e.watch.id, e]));
      entries = list.map((w) => byId.get(w.id) ?? fromLastGood(w));
      pipelineCache.sweep();
      cloneDeps?.sweep();
      for (const [key, at] of cloneChecks) if (now() - at > FINISHED_RECHECK_MS) cloneChecks.delete(key);
      // Lanes that are gone (removed, hidden, a branch without recent pipelines) drop their state.
      // An older refresh has an older lane list, so only the newest one prunes.
      if (gen !== generation) {
        return { entries, groups, branchSets, rateLimitedUntil: now() < blockedUntil ? blockedUntil : null };
      }
      const ids = new Set(list.map((w) => w.id));
      for (const map of [lastGood, checks, laneErrors]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
    }
    // An older refresh that ends after a newer one has older lane state: it writes no lane lines
    // and no snapshot.
    const result = { entries, groups, branchSets, rateLimitedUntil: now() < blockedUntil ? blockedUntil : null };
    if (gen === generation) {
      logLaneErrors(entries);
      saveSnapshot(result);
    }
    return result;
  }

  // Starts a full refresh unless the cached one is still good. Returns the cache entry.
  function startRefresh(fresh = false) {
    // A fresh refresh also reads the project lists of groups and the latest tag names again.
    // Active branches are read on every refresh.
    if (fresh) {
      groupResolver.clear();
      tagNames.clear();
    }
    // The cache time counts from the end of a refresh. While one runs (at is null), all requests wait for it.
    if (fresh || !cached || (cached.at !== null && now() - cached.at >= cacheMs)) {
      const promise = computeChains({ force: fresh });
      const entry = { at: null, promise };
      cached = entry;
      promise.then(() => { entry.at = now(); }, () => { if (cached === entry) cached = null; });
      // The first refresh that ends, also with an error, ends the snapshot answers.
      promise.finally(() => { snapshotAnswer = null; }).catch(() => {});
    }
    return cached;
  }

  // wait: the page asks again after a snapshot answer and waits for the running refresh.
  async function chains(res, fresh, wait) {
    const entry = startRefresh(fresh);
    if (snapshotAnswer && !fresh && !wait) return sendJson(res, 200, snapshotAnswer);
    sendJson(res, 200, await entry.promise);
  }

  // Rebuilds one watch now, past the cache, and puts the result into the cached list.
  async function refreshOne(res, id) {
    const t = performance.now();
    const [entry, requests] = await countRequests(async () => {
      const watch = await findLane(id);
      // An active-branches header is not a lane: its branch lanes refresh one by one.
      if (watch.ref?.type === 'active-branches') throw new HttpError(404, 'Not a lane');
      if (now() < blockedUntil) return fromLastGood(watch, RATE_LIMIT_MESSAGE);
      // The ↻ of a lane reads the variable of its own deploy nodes even after a full refresh spent the budget.
      const previous = cloneDeps ? previousUses([watch.id]) : null;
      return (await buildEntries([watch], newSource(true), { force: true, budgets: newBudgets(LANE_VARIABLE_READS), previous }))[0];
    });
    logLaneErrors([entry]);
    log.info('lane refresh', { lane: id, requests, ms: Math.round(performance.now() - t), error: entry.error ?? undefined });
    const rateLimitedUntil = now() < blockedUntil ? blockedUntil : null;
    if (cached) {
      const promise = cached.promise.then((r) => ({
        ...r,
        entries: r.entries.map((e) => (e.watch.id === id ? entry : e)),
        rateLimitedUntil,
      }));
      // The same cache entry gets the patched list, so its time keeps counting from the refresh.
      const kept = cached;
      kept.promise = promise;
      promise.catch(() => { if (cached === kept) cached = null; });
    }
    sendJson(res, 200, { entry, rateLimitedUntil, stats: { gitlabRequests: requests } });
  }

  async function serveStatic(res, path) {
    const entry = STATIC[path];
    if (!entry) throw new HttpError(404, 'Not found');
    const body = await readFile(join(publicDir, entry[0]));
    res.writeHead(200, { 'content-type': entry[1] });
    res.end(body);
  }

  // Changes to watches.json run one at a time, so two requests cannot overwrite each other.
  let writeQueue = Promise.resolve();
  function exclusive(task) {
    const run = writeQueue.then(task, task);
    writeQueue = run.catch(() => {});
    return run;
  }

  // Tests read the size of the per-lane state through this hook.
  if (expose) {
    expose.app = {
      laneStateSize: () => ({ lastGood: lastGood.size, checks: checks.size }),
      snapshotWritten: () => snapshotWrite,
      snapshotWrites: () => snapshotWrites,
    };
  }

  const handler = async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const t = performance.now();
    try {
      // Only local names: another site that points its domain at 127.0.0.1 (DNS rebinding) gets 403.
      if (!LOCAL_HOSTS.has(hostName(req.headers.host))) throw new HttpError(403, 'Forbidden host');
      if (pathname === '/api/watches' && req.method === 'GET') return sendJson(res, 200, await readWatches(watchesPath));
      if (pathname === '/api/watches' && req.method === 'POST') return await exclusive(() => addWatch(req, res));
      const del = pathname.match(/^\/api\/watches\/([^/]+)$/);
      if (del && req.method === 'DELETE') return await exclusive(() => deleteWatch(res, decodeURIComponent(del[1])));
      if (del && req.method === 'PATCH') return await exclusive(() => changeRef(req, res, decodeURIComponent(del[1])));
      const show = pathname.match(/^\/api\/watches\/([^/]+)\/show$/);
      if (show && req.method === 'POST') return await exclusive(() => showHidden(res, decodeURIComponent(show[1])));
      const refs = pathname.match(/^\/api\/watches\/([^/]+)\/refs$/);
      if (refs && req.method === 'GET') return await listRefs(res, decodeURIComponent(refs[1]), searchParams.get('search'));
      if (pathname === '/api/chains' && req.method === 'GET') return await chains(res, searchParams.get('fresh') === '1', searchParams.get('wait') === '1');
      const one = pathname.match(/^\/api\/chains\/([^/]+)\/refresh$/);
      if (one && req.method === 'POST') return await refreshOne(res, decodeURIComponent(one[1]));
      if (pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
      if (req.method === 'GET') return await serveStatic(res, pathname);
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e instanceof GitlabAuthError) {
        if (!authFailed) log.error('gitlab rejected the token');
        authFailed = true;
        return sendJson(res, 401, { error: AUTH_MESSAGE });
      }
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
      if (e instanceof GitlabError) {
        log.warn('http error', { method: req.method, path: pathname, status: 502, err: e });
        return sendJson(res, 502, { error: e.message });
      }
      // A thrown value is not always an Error (throw undefined).
      const message = String(e?.message ?? e);
      log.error('http error', { method: req.method, path: pathname, status: 500, err: message, stack: e?.stack });
      return sendJson(res, 500, { error: message });
    } finally {
      log.debug('http', { method: req.method, path: pathname, status: res.statusCode, ms: Math.round(performance.now() - t) });
    }
  };

  // Starts a full refresh without a page request, so the server has fresh data when a page opens.
  // A failure only gives a log line: the next page request starts a new refresh.
  handler.warm = () => {
    startRefresh().promise.catch((e) => log.warn('startup refresh failed', { err: e }));
  };

  return handler;
}
