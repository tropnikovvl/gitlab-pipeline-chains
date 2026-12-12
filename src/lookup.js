import { GitlabError, GitlabNotFoundError, GitlabComplexityError } from './gitlab-client.js';

// One GraphQL query asks many projects at once through aliases (l0, l1, ...). GitLab counts it
// as one request against the rate limit. Its complexity limit with a token is 250.
// Measured on gitlab.com on 2026-12-11 with `queryComplexity { score }`.
// 20 lookup aliases: complexity 183.
export const LOOKUP_BATCH = 20;

const notVisible = (project) => new GitlabNotFoundError(`Project ${project} is not found or not visible to the token`);
const lower = (s) => (s ? String(s).toLowerCase() : 'unknown');

// The alias of an item is its index, so an error path ['l3', ...] belongs to item 3.
// An error without a path belongs to the query; it explains every alias that came back empty.
export function aliasErrors(errors, prefix) {
  const byIndex = new Map();
  let general = null;
  for (const e of errors) {
    const alias = e.path?.[0];
    if (typeof alias !== 'string') {
      general ??= new GitlabError(`GraphQL: ${e.message}`);
      continue;
    }
    if (!alias.startsWith(prefix)) continue;
    const i = Number(alias.slice(prefix.length));
    if (!byIndex.has(i)) byIndex.set(i, new GitlabError(`GraphQL: ${e.message}`));
  }
  return { byIndex, general };
}

// Runs items in chunks of `size`, all chunks in parallel. A chunk over the complexity limit is
// split in two and retried, down to one item. Any other failure becomes the error of every item
// of that chunk, so other chunks still give their results.
// run(chunk) -> Promise<Map<key, value>>
export async function runBatched(items, size, run) {
  const out = new Map();
  const runChunk = async (chunk) => {
    try {
      for (const [k, v] of await run(chunk)) out.set(k, v);
    } catch (e) {
      if (e instanceof GitlabComplexityError && chunk.length > 1) {
        const half = Math.ceil(chunk.length / 2);
        await Promise.all([runChunk(chunk.slice(0, half)), runChunk(chunk.slice(half))]);
        return;
      }
      for (const item of chunk) out.set(item.key, { error: e });
    }
  };
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  await Promise.all(chunks.map(runChunk));
  return out;
}

// items: [{ key, project, ref: { type: 'branch' | 'tag', name } }]
export function buildLookupQuery(items) {
  const params = [];
  const fields = [];
  const variables = {};
  items.forEach((item, i) => {
    params.push(`$p${i}: ID!`, `$r${i}: String`);
    // A tag looks only at tag pipelines, like `scope=tags` in REST: a branch can have the same name.
    const scope = item.ref.type === 'tag' ? ', scope: TAGS' : '';
    fields.push(`l${i}: project(fullPath: $p${i}) { pipelines(ref: $r${i}${scope}, first: 1) { nodes { iid status updatedAt } } }`);
    variables[`p${i}`] = item.project;
    variables[`r${i}`] = item.ref.name;
  });
  return { query: `query Lookup(${params.join(', ')}) {\n${fields.join('\n')}\n}`, variables };
}

// Map<key, { iid, status, updatedAt } | null | { error }>. null: the ref has no pipeline.
export function parseLookup(items, data, errors = []) {
  const { byIndex, general } = aliasErrors(errors, 'l');
  const out = new Map();
  items.forEach((item, i) => {
    const project = data?.[`l${i}`];
    if (byIndex.has(i)) out.set(item.key, { error: byIndex.get(i) });
    else if (!project) out.set(item.key, { error: general ?? notVisible(item.project) });
    else {
      const p = project.pipelines?.nodes?.[0];
      out.set(item.key, p ? { iid: String(p.iid), status: lower(p.status), updatedAt: p.updatedAt } : null);
    }
  });
  return out;
}

// The newest pipeline of each item's ref, in ceil(n / batch) queries.
export function lookupStarts(client, items, { batch = LOOKUP_BATCH } = {}) {
  return runBatched(items, batch, async (chunk) => {
    const { query, variables } = buildLookupQuery(chunk);
    const { data, errors } = await client.graphqlPartial(query, variables);
    return parseLookup(chunk, data, errors);
  });
}

// 12 branch aliases: complexity 219 (20 aliases: 363, over the limit).
export const BRANCH_BATCH = 12;

// items: [{ key, project, days }]
export function buildBranchesQuery(items, now = Date.now()) {
  const params = [];
  const fields = [];
  const variables = {};
  items.forEach((item, i) => {
    params.push(`$p${i}: ID!`, `$u${i}: Time`);
    // scope: BRANCHES gives the newest pipeline of each branch.
    fields.push(`b${i}: project(fullPath: $p${i}) { repository { rootRef } pipelines(scope: BRANCHES, updatedAfter: $u${i}, first: 100) { nodes { iid ref status updatedAt } } }`);
    variables[`p${i}`] = item.project;
    variables[`u${i}`] = new Date(now - item.days * 86_400_000).toISOString();
  });
  return { query: `query Branches(${params.join(', ')}) {\n${fields.join('\n')}\n}`, variables };
}

// Map<key, { defaultBranch, branches: [{ name, iid, status, updatedAt }] } | { error }>.
// Branches come newest first.
export function parseBranches(items, data, errors = []) {
  const { byIndex, general } = aliasErrors(errors, 'b');
  const out = new Map();
  items.forEach((item, i) => {
    const project = data?.[`b${i}`];
    if (byIndex.has(i)) return out.set(item.key, { error: byIndex.get(i) });
    if (!project) return out.set(item.key, { error: general ?? notVisible(item.project) });
    const branches = (project.pipelines?.nodes ?? [])
      .map((p) => ({ name: p.ref, iid: String(p.iid), status: lower(p.status), updatedAt: p.updatedAt }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    out.set(item.key, { defaultBranch: project.repository?.rootRef ?? null, branches });
  });
  return out;
}

// Active branches, their newest pipelines and the default branch of every project, in batches.
export function lookupBranches(client, items, { batch = BRANCH_BATCH, now = Date.now() } = {}) {
  return runBatched(items, batch, async (chunk) => {
    const { query, variables } = buildBranchesQuery(chunk, now);
    const { data, errors } = await client.graphqlPartial(query, variables);
    return parseBranches(chunk, data, errors);
  });
}

// Builds and parses one aliased query of a clone dependency: `fields(i)` is the alias body.
function aliased(name, prefix, items, param, value, field) {
  const params = [];
  const fields = [];
  const variables = {};
  items.forEach((item, i) => {
    params.push(`$p${i}: ID!`, `$${param}${i}: String`);
    fields.push(`${prefix}${i}: project(fullPath: $p${i}) { ${field(i)} }`);
    variables[`p${i}`] = item.project;
    variables[`${param}${i}`] = value(item);
  });
  return { query: `query ${name}(${params.join(', ')}) {\n${fields.join('\n')}\n}`, variables };
}

function parseAliased(prefix, items, data, errors, pick) {
  const { byIndex, general } = aliasErrors(errors, prefix);
  const out = new Map();
  items.forEach((item, i) => {
    const project = data?.[`${prefix}${i}`];
    if (byIndex.has(i)) out.set(item.key, { error: byIndex.get(i) });
    else if (!project) out.set(item.key, { error: general ?? notVisible(item.project) });
    else out.set(item.key, pick(project));
  });
  return out;
}

// Measured on 2026-12-12: 14 heads aliases cost 241, 20 cost 343 (over the limit). 12 cost about 207.
export const HEAD_BATCH = 12;

// items: [{ key, project, branch }]. The last commit of the tree root is the head of the branch.
// refType: HEADS skips a tag with the same name, which git rev-parse would take first.
export function buildHeadsQuery(items) {
  return aliased('Heads', 'h', items, 'r', (item) => item.branch,
    (i) => `repository { tree(ref: $r${i}, refType: HEADS) { lastCommit { sha committedDate webPath } } }`);
}

// Map<key, { sha, committedAt, webPath } | null | { error }>. null: the branch is not found.
export function parseHeads(items, data, errors = []) {
  return parseAliased('h', items, data, errors, (project) => {
    const c = project.repository?.tree?.lastCommit;
    return c ? { sha: c.sha, committedAt: c.committedDate, webPath: c.webPath } : null;
  });
}

export function lookupHeads(client, items, { batch = HEAD_BATCH } = {}) {
  return runBatched(items, batch, async (chunk) => {
    const { query, variables } = buildHeadsQuery(chunk);
    const { data, errors } = await client.graphqlPartial(query, variables);
    return parseHeads(chunk, data, errors);
  });
}

// Measured on 2026-12-12: 10 sha pipeline aliases (two pipelines fields each) cost 193, 13 cost 250.
export const SHA_BATCH = 10;

// items: [{ key, project, sha, ref }]. One commit can have pipelines of several refs (a branch and
// a tag on the same commit): the pipeline of the cloned ref comes first, any pipeline is the fallback.
export function buildShaPipelinesQuery(items) {
  const params = [];
  const fields = [];
  const variables = {};
  const nodes = '{ nodes { iid status path } }';
  items.forEach((item, i) => {
    params.push(`$p${i}: ID!`, `$s${i}: String`, `$r${i}: String`);
    fields.push(`s${i}: project(fullPath: $p${i}) { ref: pipelines(sha: $s${i}, ref: $r${i}, first: 1) ${nodes} any: pipelines(sha: $s${i}, first: 1) ${nodes} }`);
    variables[`p${i}`] = item.project;
    variables[`s${i}`] = item.sha;
    variables[`r${i}`] = item.ref;
  });
  return { query: `query ShaPipelines(${params.join(', ')}) {\n${fields.join('\n')}\n}`, variables };
}

// Map<key, { iid, status, webPath } | null | { error }>. null: the commit has no pipeline.
export function parseShaPipelines(items, data, errors = []) {
  return parseAliased('s', items, data, errors, (project) => {
    const p = project.ref?.nodes?.[0] ?? project.any?.nodes?.[0];
    return p ? { iid: String(p.iid), status: lower(p.status), webPath: p.path } : null;
  });
}

export function lookupShaPipelines(client, items, { batch = SHA_BATCH } = {}) {
  return runBatched(items, batch, async (chunk) => {
    const { query, variables } = buildShaPipelinesQuery(chunk);
    const { data, errors } = await client.graphqlPartial(query, variables);
    return parseShaPipelines(chunk, data, errors);
  });
}
