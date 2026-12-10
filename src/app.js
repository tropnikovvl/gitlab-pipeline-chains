import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readWatches, writeWatches } from './watches.js';
import { parseGitlabUrl } from './gitlab-url.js';
import { projectId, GitlabError, GitlabAuthError } from './gitlab-client.js';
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

export function createApp({ config, client, tagCache, publicDir }) {
  const { watchesPath, gitlabUrl } = config;

  async function resolveRef(parsed, ref) {
    if (ref) return ref;
    if (parsed.pipelineId) {
      const p = await client.rest(`/projects/${projectId(parsed.project)}/pipelines/${parsed.pipelineId}`);
      return p.tag ? { type: 'latest-tag' } : { type: 'branch', name: p.ref };
    }
    const project = await client.rest(`/projects/${projectId(parsed.project)}`);
    return { type: 'branch', name: project.default_branch };
  }

  async function addWatch(req, res) {
    const body = await readBody(req);
    let parsed;
    try {
      parsed = parseGitlabUrl(String(body.url ?? ''), gitlabUrl);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    const ref = await resolveRef(parsed, body.ref);
    const watch = { id: randomUUID().slice(0, 8), project: parsed.project, ref };
    const list = await readWatches(watchesPath);
    list.push(watch);
    await writeWatches(watchesPath, list);
    sendJson(res, 201, watch);
  }

  async function deleteWatch(res, id) {
    const list = await readWatches(watchesPath);
    const rest = list.filter((w) => w.id !== id);
    if (rest.length === list.length) throw new HttpError(404, 'Watch not found');
    await writeWatches(watchesPath, rest);
    sendJson(res, 204);
  }

  async function chainFor(watch) {
    try {
      const start = await findLatestPipeline(client, watch, tagCache);
      if (!start) return { watch, chain: null, error: 'No pipelines', viaTriggerToken: false };
      const { root, viaTriggerToken } = await buildChain(client, start, gitlabUrl);
      return { watch, chain: root, error: null, viaTriggerToken };
    } catch (e) {
      if (e instanceof GitlabAuthError) throw e;
      return { watch, chain: null, error: e.message, viaTriggerToken: false };
    }
  }

  async function chains(res) {
    const list = await readWatches(watchesPath);
    sendJson(res, 200, await Promise.all(list.map(chainFor)));
  }

  async function serveStatic(res, path) {
    const entry = STATIC[path];
    if (!entry) throw new HttpError(404, 'Not found');
    const body = await readFile(join(publicDir, entry[0]));
    res.writeHead(200, { 'content-type': entry[1] });
    res.end(body);
  }

  return async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    try {
      if (pathname === '/api/watches' && req.method === 'GET') return sendJson(res, 200, await readWatches(watchesPath));
      if (pathname === '/api/watches' && req.method === 'POST') return await addWatch(req, res);
      const del = pathname.match(/^\/api\/watches\/([^/]+)$/);
      if (del && req.method === 'DELETE') return await deleteWatch(res, decodeURIComponent(del[1]));
      if (pathname === '/api/chains' && req.method === 'GET') return await chains(res);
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
