// GraphQL-shaped pipeline fixtures and a fake client that serves them.

export function job(name, stage, status, { bridge = false, downstream = null, project = 'group/x', startedAt = null, allowFailure, scheduledAt } = {}) {
  return {
    name,
    status,
    startedAt,
    ...(allowFailure === undefined ? {} : { allowFailure }),
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
    webPath: `/${project}/-/jobs/${name}`,
    kind: bridge ? 'BRIDGE' : 'BUILD',
    stage: { name: stage },
    downstreamPipeline: downstream,
  };
}

export function pipeline({ project, iid, status = 'SUCCESS', ref = 'main', tag = false, source = 'push', upstream = null, stages, jobs, pages, updatedAt = '2026-12-11T10:05:00Z' }) {
  const jobNodes = jobs.map((j) => ({ ...j, webPath: `/${project}/-/jobs/${j.name}` }));
  return {
    id: `gid://gitlab/Ci::Pipeline/${project}/${iid}`,
    iid: String(iid),
    status,
    ref,
    refPath: `refs/${tag ? 'tags' : 'heads'}/${ref}`,
    sha: `sha${iid}0000000000`,
    createdAt: '2026-12-11T10:00:00Z',
    updatedAt,
    path: `/${project}/-/pipelines/${iid}`,
    source,
    project: { fullPath: project },
    upstream,
    stages: { nodes: stages.map((name) => ({ name })) },
    jobs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: jobNodes },
    _pages: pages,
  };
}

export const link = (project, iid) => ({ iid: String(iid), project: { fullPath: project } });

// Backend triggers deploy and docs; deploy has a skipped trigger.
export function standardChain() {
  return [
    pipeline({
      project: 'group/backend', iid: 4812,
      stages: ['build', 'deploy'],
      jobs: [
        job('compile', 'build', 'SUCCESS'),
        job('trigger-deploy', 'deploy', 'SUCCESS', { bridge: true, downstream: link('group/deploy', 991) }),
        job('trigger-docs', 'deploy', 'SUCCESS', { bridge: true, downstream: link('group/docs', 207) }),
      ],
    }),
    pipeline({
      project: 'group/deploy', iid: 991, status: 'FAILED', source: 'pipeline',
      upstream: link('group/backend', 4812),
      stages: ['apply', 'notify'],
      jobs: [
        job('apply-prod', 'apply', 'FAILED'),
        job('trigger-notify', 'notify', 'SKIPPED', { bridge: true }),
      ],
    }),
    pipeline({
      project: 'group/docs', iid: 207, source: 'pipeline',
      upstream: link('group/backend', 4812),
      stages: ['publish'],
      jobs: [job('pages', 'publish', 'SUCCESS')],
    }),
  ];
}

// Numbers of the aliases in a batched query: variables p0, p1, ...
const aliasCount = (vars) => Object.keys(vars).filter((k) => /^p\d+$/.test(k)).length;

// A thrown 429 or auth error fails the whole request, like an HTTP error. Others fail one alias.
const failsRequest = (e) => e.status === 429 || e.status === 401;

// A fake GitLab GraphQL API over fixed pipelines.
// latest(project, ref) -> iid | null answers Lookup queries. ref is { type, name }.
// branches(project) -> [branch names] | null answers Branches queries; each branch gets the
// pipeline from latest(). The default branch is 'main'.
// heads(project, branch) -> sha | null answers Heads queries.
// shaPipeline(project, sha, ref) -> { iid, status } | null answers ShaPipelines queries.
export function fakeGraphqlClient(pipelines, { latest = () => null, branches = () => null, heads = () => null, shaPipeline = () => null } = {}) {
  const byKey = new Map(pipelines.map((p) => [`${p.project.fullPath}#${p.iid}`, p]));
  const calls = [];
  const queries = [];

  async function lookup(query, vars) {
    const data = {};
    const errors = [];
    for (let i = 0; i < aliasCount(vars); i += 1) {
      const project = vars[`p${i}`];
      const tag = new RegExp(`l${i}: project\\(fullPath: \\$p${i}\\) \\{ pipelines\\(ref: \\$r${i}, scope: TAGS`).test(query);
      let iid;
      try {
        iid = await latest(project, { type: tag ? 'tag' : 'branch', name: vars[`r${i}`] });
      } catch (e) {
        // A missing project is a null alias without an error, like on gitlab.com.
        if (failsRequest(e)) throw e;
        data[`l${i}`] = null;
        if (e.name !== 'GitlabNotFoundError') errors.push({ message: e.message, path: [`l${i}`, 'pipelines'] });
        continue;
      }
      const p = iid == null ? null : byKey.get(`${project}#${iid}`) ?? { iid: String(iid), status: 'SUCCESS', updatedAt: '2026-12-11T10:05:00Z' };
      data[`l${i}`] = { pipelines: { nodes: p ? [{ iid: String(p.iid), status: p.status, updatedAt: p.updatedAt }] : [] } };
    }
    return { data, errors };
  }

  async function branchQuery(vars) {
    const data = {};
    for (let i = 0; i < aliasCount(vars); i += 1) {
      const project = vars[`p${i}`];
      const names = await branches(project);
      if (!names) {
        data[`b${i}`] = null;
        continue;
      }
      const nodes = [];
      for (const name of names) {
        const iid = await latest(project, { type: 'branch', name });
        const p = byKey.get(`${project}#${iid}`);
        nodes.push({ iid: String(iid), ref: name, status: p?.status ?? 'SUCCESS', updatedAt: p?.updatedAt ?? '2026-12-11T10:05:00Z' });
      }
      data[`b${i}`] = { repository: { rootRef: 'main' }, pipelines: { nodes } };
    }
    return { data, errors: [] };
  }

  async function headsQuery(vars) {
    const data = {};
    for (let i = 0; i < aliasCount(vars); i += 1) {
      const sha = await heads(vars[`p${i}`], vars[`r${i}`]);
      const lastCommit = sha ? { sha, committedDate: '2026-12-11T09:00:00Z', webPath: `/${vars[`p${i}`]}/-/commit/${sha}` } : null;
      data[`h${i}`] = { repository: { tree: lastCommit ? { lastCommit } : null } };
    }
    return { data, errors: [] };
  }

  async function shaQuery(vars) {
    const data = {};
    for (let i = 0; i < aliasCount(vars); i += 1) {
      const p = await shaPipeline(vars[`p${i}`], vars[`s${i}`], vars[`r${i}`]);
      const nodes = p ? [{ iid: String(p.iid), status: p.status, path: `/${vars[`p${i}`]}/-/pipelines/${p.iid}` }] : [];
      data[`s${i}`] = { ref: { nodes }, any: { nodes } };
    }
    return { data, errors: [] };
  }

  // Probe and Details queries: aliases q0.. / d0.. with variables p0, i0, ...
  function pipelineQuery(prefix, vars, pick) {
    const data = {};
    for (let i = 0; i < aliasCount(vars); i += 1) {
      const p = byKey.get(`${vars[`p${i}`]}#${vars[`i${i}`]}`);
      data[`${prefix}${i}`] = p ? { pipeline: pick(p) } : null;
    }
    return { data, errors: [] };
  }

  return {
    calls,
    queries,
    add(p) {
      byKey.set(`${p.project.fullPath}#${p.iid}`, p);
    },
    async graphql(query, vars) {
      calls.push(vars);
      const p = byKey.get(`${vars.path}#${vars.iid}`);
      if (!p) return { project: null };
      if (p._pages && vars.after) {
        return { project: { pipeline: { ...p, jobs: p._pages[vars.after] } } };
      }
      return { project: { pipeline: p } };
    },
    async graphqlPartial(query, vars) {
      const name = query.match(/^query (\w+)/)?.[1];
      queries.push({ name, vars, size: aliasCount(vars) });
      if (name === 'Lookup') return lookup(query, vars);
      if (name === 'Branches') return branchQuery(vars);
      if (name === 'Heads') return headsQuery(vars);
      if (name === 'ShaPipelines') return shaQuery(vars);
      if (name === 'Probe') return pipelineQuery('q', vars, (p) => ({ iid: p.iid, status: p.status, updatedAt: p.updatedAt, upstream: p.upstream }));
      // A copy, like JSON from the network: a test that changes a fixture does not change the cache.
      if (name === 'Details') return pipelineQuery('d', vars, (p) => structuredClone(p));
      throw new Error(`fake GitLab: unknown query ${name}`);
    },
  };
}
