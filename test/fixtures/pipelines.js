// GraphQL-shaped pipeline fixtures and a fake client that serves them.

export function job(name, stage, status, { bridge = false, downstream = null, project = 'group/x' } = {}) {
  return {
    name,
    status,
    webPath: `/${project}/-/jobs/${name}`,
    kind: bridge ? 'BRIDGE' : 'BUILD',
    stage: { name: stage },
    downstreamPipeline: downstream,
  };
}

export function pipeline({ project, iid, status = 'SUCCESS', ref = 'main', source = 'push', upstream = null, stages, jobs, pages }) {
  const jobNodes = jobs.map((j) => ({ ...j, webPath: `/${project}/-/jobs/${j.name}` }));
  return {
    id: `gid://gitlab/Ci::Pipeline/${project}/${iid}`,
    iid: String(iid),
    status,
    ref,
    sha: `sha${iid}0000000000`,
    createdAt: '2026-12-11T10:00:00Z',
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

export function fakeGraphqlClient(pipelines) {
  const byKey = new Map(pipelines.map((p) => [`${p.project.fullPath}#${p.iid}`, p]));
  const calls = [];
  return {
    calls,
    async graphql(query, vars) {
      calls.push(vars);
      const p = byKey.get(`${vars.path}#${vars.iid}`);
      if (!p) return { project: null };
      if (p._pages && vars.after) {
        return { project: { pipeline: { ...p, jobs: p._pages[vars.after] } } };
      }
      return { project: { pipeline: p } };
    },
  };
}
