import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readWatches, writeWatches, validateRef } from './watches.js';
import { parseGitlabUrl } from './gitlab-url.js';
import { projectId, GitlabError, GitlabAuthError, GitlabNotFoundError } from './gitlab-client.js';
import { findLatestPipeline } from './latest-pipeline.js';
import { buildChain } from './chain.js';
import { createGroupResolver, expandWatches, parseMemberId } from './groups.js';
import { createBranchResolver, expandActiveBranches } from './branches.js';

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

export function createApp({ config, client, publicDir, cacheMs = 20_000, groupTtlMs, now = Date.now }) {
  const { watchesPath, gitlabUrl } = config;
  const groupResolver = createGroupResolver({ client, ttlMs: groupTtlMs, now });

  // Lanes from watches.json: project watches as they are, group watches expanded to their projects.
  const branchResolver = createBranchResolver({ client, now });

  // Lanes from watches.json: groups expand to their projects, active-branches lanes to their branches.
  async function readLanes() {
    const { lanes, groups } = await expandWatches(await readWatches(watchesPath), groupResolver);
    const { lanes: expanded, branchSets } = await expandActiveBranches(lanes, branchResolver);
    return { lanes: expanded, groups, branchSets };
  }

  async function findLane(id) {
    const { lanes, branchSets } = await readLanes();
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
    sendJson(res, 204);
  }

  async function deleteWatch(res, id) {
    const member = parseMemberId(id);
    if (member) {
      const { list, watch } = await findWatch(member.groupId);
      watch.excluded = [...new Set([...(watch.excluded ?? []), member.project])];
      await writeWatches(watchesPath, list);
      invalidate();
      return sendJson(res, 204);
    }
    const list = await readWatches(watchesPath);
    const rest = list.filter((w) => w.id !== id);
    if (rest.length === list.length) throw new HttpError(404, 'Watch not found');
    await writeWatches(watchesPath, rest);
    invalidate();
    sendJson(res, 204);
  }

  // State shared by all browser tabs: one refresh at a time, its result kept for cacheMs,
  // the last good entry of every watch, and a pause after GitLab answers 429.
  let cached = null;
  let blockedUntil = 0;
  const lastGood = new Map();

  const invalidate = () => { cached = null; };

  function fromLastGood(watch, error) {
    const prev = lastGood.get(watch.id);
    if (prev) return { ...prev, watch, stale: true };
    return { watch, chain: null, error, viaTriggerToken: false, stale: false };
  }

  async function chainFor(watch, shared) {
    try {
      const start = await findLatestPipeline(client, watch);
      if (!start) return { watch, chain: null, error: null, empty: true, viaTriggerToken: false, stale: false };
      const { root, viaTriggerToken } = await buildChain(client, start, gitlabUrl, shared);
      const entry = { watch, chain: root, error: null, viaTriggerToken, stale: false };
      lastGood.set(watch.id, entry);
      return entry;
    } catch (e) {
      if (e instanceof GitlabAuthError) throw e;
      if (e instanceof GitlabError && e.status === 429) {
        blockedUntil = Math.max(blockedUntil, now() + (e.retryAfterSec ?? 60) * 1000);
        return fromLastGood(watch, RATE_LIMIT_MESSAGE);
      }
      return { watch, chain: null, error: e.message, viaTriggerToken: false, stale: false };
    }
  }

  async function computeChains() {
    const { lanes: list, groups, branchSets } = await readLanes();
    for (const g of [...groups, ...branchSets]) {
      if (g.retryAfterSec) blockedUntil = Math.max(blockedUntil, now() + g.retryAfterSec * 1000);
    }
    let entries;
    if (now() < blockedUntil) {
      entries = list.map((w) => fromLastGood(w, RATE_LIMIT_MESSAGE));
    } else {
      const shared = new Map();
      entries = await Promise.all(list.map((w) => chainFor(w, shared)));
    }
    return { entries, groups, branchSets, rateLimitedUntil: now() < blockedUntil ? blockedUntil : null };
  }

  async function chains(res, fresh) {
    // A fresh refresh also reads the project lists of groups and the active branches again.
    if (fresh) {
      groupResolver.clear();
      branchResolver.clear();
    }
    if (fresh || !cached || now() - cached.at >= cacheMs) {
      const promise = computeChains();
      cached = { at: now(), promise };
      promise.catch(() => { if (cached?.promise === promise) cached = null; });
    }
    sendJson(res, 200, await cached.promise);
  }

  // Rebuilds one watch now, past the cache, and puts the result into the cached list.
  async function refreshOne(res, id) {
    const watch = await findLane(id);
    const entry = now() < blockedUntil ? fromLastGood(watch, RATE_LIMIT_MESSAGE) : await chainFor(watch, new Map());
    const rateLimitedUntil = now() < blockedUntil ? blockedUntil : null;
    if (cached) {
      const promise = cached.promise.then((r) => ({
        ...r,
        entries: r.entries.map((e) => (e.watch.id === id ? entry : e)),
        rateLimitedUntil,
      }));
      cached = { at: cached.at, promise };
      promise.catch(() => { if (cached?.promise === promise) cached = null; });
    }
    sendJson(res, 200, { entry, rateLimitedUntil });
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

  return async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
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
      if (pathname === '/api/chains' && req.method === 'GET') return await chains(res, searchParams.get('fresh') === '1');
      const one = pathname.match(/^\/api\/chains\/([^/]+)\/refresh$/);
      if (one && req.method === 'POST') return await refreshOne(res, decodeURIComponent(one[1]));
      if (pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
      if (req.method === 'GET') return await serveStatic(res, pathname);
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e instanceof GitlabAuthError) return sendJson(res, 401, { error: AUTH_MESSAGE });
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
      if (e instanceof GitlabError) return sendJson(res, 502, { error: e.message });
      return sendJson(res, 500, { error: e.message });
    }
  };
}
