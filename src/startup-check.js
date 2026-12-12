import { GitlabError, GitlabAuthError } from './gitlab-client.js';
import { runBatched } from './lookup.js';
import { silentLogger } from './log.js';

// Paths per GraphQL query: each alias asks only an id, so 50 stay far below the complexity limit.
export const ACCESS_BATCH = 50;
export const EXPIRY_WARN_DAYS = 7;

const REJECTED = 'GitLab rejected the token (401): it is wrong, expired or revoked';
const DAY_MS = 24 * 60 * 60 * 1000;

// items: [{ key, kind: 'project' | 'group', path }]. The alias and its variable share a name: p0, g1, ...
export function buildAccessQuery(items) {
  const params = [];
  const fields = [];
  const variables = {};
  items.forEach((item, i) => {
    const name = `${item.kind === 'group' ? 'g' : 'p'}${i}`;
    params.push(`$${name}: ID!`);
    fields.push(`${name}: ${item.kind}(fullPath: $${name}) { id }`);
    variables[name] = item.path;
  });
  return { query: `query Access(${params.join(', ')}) { ${fields.join(' ')} }`, variables };
}

async function readAccess(client, items) {
  return runBatched(items, ACCESS_BATCH, async (chunk) => {
    const { query, variables } = buildAccessQuery(chunk);
    const { data } = await client.graphqlPartial(query, variables);
    const names = Object.keys(variables);
    return new Map(chunk.map((item, i) => [item.key, data[names[i]] ? { ok: true } : { ok: false }]));
  });
}

// Makes sure at start that the token can read GitLab: 2 REST calls and 1 GraphQL call per 50 paths.
// Returns { fatal }: a text when the token cannot read, else null. GitLab being down, slow or
// over the rate limit only skips the check. watches is the list from watches.json, or the Error
// of reading it.
export async function checkAccess({ client, watches, log = silentLogger, now = Date.now, gitlabUrl }) {
  try {
    let self = null;
    try {
      self = await client.rest('/personal_access_tokens/self');
    } catch (e) {
      if (e instanceof GitlabAuthError) throw e;
      if (!(e instanceof GitlabError) || ![403, 404].includes(e.status)) throw e;
      log.warn('token scopes unknown', { err: e });
    }
    if (self) {
      if (self.active === false) return { fatal: 'the token is not active' };
      const scopes = self.scopes ?? [];
      if (!scopes.includes('read_api') && !scopes.includes('api')) {
        return { fatal: `the token needs the read_api scope, it has: ${scopes.join(', ') || 'none'}` };
      }
      if (self.expires_at) {
        const days = Math.ceil((Date.parse(self.expires_at) - now()) / DAY_MS);
        if (days <= EXPIRY_WARN_DAYS) log.warn('token expires soon', { expires: self.expires_at, days });
      }
    }
    const user = await client.rest('/user');
    log.info('gitlab ok', {
      user: user?.username, token: self?.name, scopes: self?.scopes?.join(','), expires: self?.expires_at ?? undefined, gitlab: gitlabUrl,
    });

    if (watches instanceof Error) {
      log.warn('watches.json unreadable', { err: watches });
      return { fatal: null };
    }
    const items = [];
    const seen = new Set();
    for (const w of watches ?? []) {
      const kind = w.group ? 'group' : 'project';
      const path = w.group ?? w.project;
      const key = `${kind}:${path}`;
      if (!path || seen.has(key)) continue;
      seen.add(key);
      items.push({ key, kind, path });
    }
    const results = items.length ? await readAccess(client, items) : new Map();
    let failed = 0;
    for (const item of items) {
      const r = results.get(item.key);
      if (r?.error) throw r.error;
      if (!r?.ok) {
        failed += 1;
        log.warn('watch not readable', { path: item.path, kind: item.kind, reason: 'not found or no access' });
      }
    }
    if (!failed) log.info('watches ok', { count: items.length });
    return { fatal: null };
  } catch (e) {
    if (e instanceof GitlabAuthError) return { fatal: REJECTED };
    if (e instanceof GitlabError) {
      log.warn('startup check skipped', { err: e });
      return { fatal: null };
    }
    throw e;
  }
}
