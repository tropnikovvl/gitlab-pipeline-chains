import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readWatches, writeWatches, validateRef } from './watches.js';
import { parseGitlabUrl } from './gitlab-url.js';
import { projectId, GitlabError, GitlabAuthError, GitlabNotFoundError } from './gitlab-client.js';
import { findLatestPipeline } from './latest-pipeline.js';
import { buildChain } from './chain.js';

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

const RATE_LIMIT_MESSAGE = 'GitLab rate limit reached, waiting before the next request';

export function createApp({ config, client, publicDir, cacheMs = 20_000, now = Date.now }) {
  const { watchesPath, gitlabUrl } = config;

  const MAX_GROUP_PAGES = 50;

  // Returns [{ project, ref }] for a pipeline, project or group link.
  // A group gives one entry per project; ref is null for a project without a default branch.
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
    const projects = [];
    let page = 1;
    for (let i = 0; i < MAX_GROUP_PAGES && page; i += 1) {
      const { data, nextPage } = await client.restPage(`/groups/${group.id}/projects`, {
        include_subgroups: true, archived: false, order_by: 'path', sort: 'asc', per_page: 100, page,
      });
      projects.push(...data);
      page = nextPage;
    }
    return projects.map(fromProject);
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
    const { watch } = await findWatch(id);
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
    const { list, watch } = await findWatch(id);
    watch.ref = body.ref.type === 'latest-tag' ? { type: 'latest-tag' } : { type: body.ref.type, name: body.ref.name };
    await writeWatches(watchesPath, list);
    lastGood.delete(id);
    invalidate();
    sendJson(res, 200, watch);
  }

  async function deleteWatch(res, id) {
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
      if (!start) return { watch, chain: null, error: 'No pipelines', viaTriggerToken: false, stale: false };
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
    const list = await readWatches(watchesPath);
    let entries;
    if (now() < blockedUntil) {
      entries = list.map((w) => fromLastGood(w, RATE_LIMIT_MESSAGE));
    } else {
      const shared = new Map();
      entries = await Promise.all(list.map((w) => chainFor(w, shared)));
    }
    return { entries, rateLimitedUntil: now() < blockedUntil ? blockedUntil : null };
  }

  async function chains(res, fresh) {
    if (fresh || !cached || now() - cached.at >= cacheMs) {
      const promise = computeChains();
      cached = { at: now(), promise };
      promise.catch(() => { if (cached?.promise === promise) cached = null; });
    }
    sendJson(res, 200, await cached.promise);
  }

  // Rebuilds one watch now, past the cache, and puts the result into the cached list.
  async function refreshOne(res, id) {
    const list = await readWatches(watchesPath);
    const watch = list.find((w) => w.id === id);
    if (!watch) throw new HttpError(404, 'Watch not found');
    const entry = now() < blockedUntil ? fromLastGood(watch, RATE_LIMIT_MESSAGE) : await chainFor(watch, new Map());
    const rateLimitedUntil = now() < blockedUntil ? blockedUntil : null;
    if (cached) {
      const promise = cached.promise.then((r) => ({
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

  return async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    try {
      if (pathname === '/api/watches' && req.method === 'GET') return sendJson(res, 200, await readWatches(watchesPath));
      if (pathname === '/api/watches' && req.method === 'POST') return await addWatch(req, res);
      const del = pathname.match(/^\/api\/watches\/([^/]+)$/);
      if (del && req.method === 'DELETE') return await deleteWatch(res, decodeURIComponent(del[1]));
      if (del && req.method === 'PATCH') return await changeRef(req, res, decodeURIComponent(del[1]));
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
