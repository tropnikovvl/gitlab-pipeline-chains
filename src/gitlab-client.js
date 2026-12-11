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

export const projectId = (path) => encodeURIComponent(path);

const DEFAULT_TIMEOUT_MS = 15_000;

export function createGitlabClient({ baseUrl, token, fetch = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  async function request(url, init) {
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new GitlabError(`GitLab is unreachable: ${e.message}`, 0);
    }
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

  return {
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
      const res = await request(`${baseUrl}/api/graphql`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      const body = await res.json();
      if (body.errors?.length) throw new GitlabError(`GraphQL: ${body.errors[0].message}`, res.status);
      return body.data;
    },
  };
}
