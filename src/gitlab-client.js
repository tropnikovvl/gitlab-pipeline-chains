import { silentLogger } from './log.js';

export class GitlabError extends Error {
  constructor(message = 'GitLab error', status = 0) {
    super(message);
    this.name = 'GitlabError';
    this.status = status;
  }
}

export class GitlabAuthError extends GitlabError {
  constructor(message = 'GitLab rejected the token (401)') {
    super(message, 401);
    this.name = 'GitlabAuthError';
  }
}

export class GitlabNotFoundError extends GitlabError {
  constructor(message = 'Not found in GitLab (404)') {
    super(message, 404);
    this.name = 'GitlabNotFoundError';
  }
}

// GitLab refuses a GraphQL query over its complexity limit (250 with a token).
export class GitlabComplexityError extends GitlabError {
  constructor(message = 'GraphQL query is too complex') {
    super(message, 200);
    this.name = 'GitlabComplexityError';
  }
}

export const projectId = (path) => encodeURIComponent(path);

const DEFAULT_TIMEOUT_MS = 15_000;

export function createGitlabClient({ baseUrl, token, fetch = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, log = silentLogger }) {
  // Every call counts, also a failed one: GitLab counts it against the rate limit too.
  let requests = 0;
  let remaining = null;
  let resetAt = null;

  function readRateLimit(headers) {
    const left = headers.get('ratelimit-remaining');
    const reset = headers.get('ratelimit-reset');
    if (left !== null && left !== '') remaining = Number(left);
    if (reset !== null && reset !== '') resetAt = Number(reset) * 1000;
  }

  async function request(url, init) {
    requests += 1;
    // The URL carries no token: it goes in a header.
    const method = init?.method ?? 'GET';
    const path = url.startsWith(baseUrl) ? url.slice(baseUrl.length) : url;
    const t = performance.now();
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      log.debug('gitlab failed', { method, path, ms: Math.round(performance.now() - t), err: e });
      throw new GitlabError(`GitLab is unreachable: ${e.message}`, 0);
    }
    readRateLimit(res.headers);
    const left = res.headers.get('ratelimit-remaining');
    log.debug('gitlab', { method, path, status: res.status, ms: Math.round(performance.now() - t), remaining: left || undefined });
    if (res.status === 401) throw new GitlabAuthError();
    if (res.status === 404) throw new GitlabNotFoundError(`Not found in GitLab (404): ${url}`);
    if (!res.ok) {
      const err = new GitlabError(`GitLab responded ${res.status}`, res.status);
      if (res.status === 429) err.retryAfterSec = Number(res.headers.get('retry-after')) || 60;
      throw err;
    }
    return res;
  }

  function restUrl(path, query = {}) {
    const qs = new URLSearchParams(
      Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]),
    ).toString();
    return `${baseUrl}/api/v4${path}${qs ? '?' + qs : ''}`;
  }

  const restInit = () => ({ headers: { 'PRIVATE-TOKEN': token } });

  async function postGraphql(query, variables) {
    const res = await request(`${baseUrl}/api/graphql`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    return { res, body: await res.json() };
  }

  return {
    stats() {
      return { requests, remaining, resetAt };
    },

    async rest(path, query) {
      const res = await request(restUrl(path, query), restInit());
      return res.json();
    },

    async restPage(path, query) {
      const res = await request(restUrl(path, query), restInit());
      const next = res.headers.get('x-next-page');
      return { data: await res.json(), nextPage: next ? Number(next) : null };
    },

    async graphql(query, variables) {
      const { res, body } = await postGraphql(query, variables);
      if (body.errors?.length) throw new GitlabError(`GraphQL: ${body.errors[0].message}`, res.status);
      return body.data;
    },

    // For queries with many aliases: an error in one alias keeps the data of the others.
    async graphqlPartial(query, variables) {
      const { res, body } = await postGraphql(query, variables);
      const errors = body.errors ?? [];
      const complex = errors.find((e) => /complexity/i.test(e.message));
      if (complex) throw new GitlabComplexityError(`GraphQL: ${complex.message}`);
      if (!body.data && errors.length) throw new GitlabError(`GraphQL: ${errors[0].message}`, res.status);
      return { data: body.data ?? {}, errors };
    },
  };
}
