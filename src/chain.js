import { GitlabNotFoundError } from './gitlab-client.js';

const MAX_DEPTH = 10;

export const PIPELINE_QUERY = `
query Pipeline($path: ID!, $iid: ID!, $after: String) {
  project(fullPath: $path) {
    pipeline(iid: $iid) {
      id iid status ref sha createdAt startedAt finishedAt path source
      project { fullPath }
      upstream { iid project { fullPath } }
      stages { nodes { name } }
      jobs(retried: false, first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          name status webPath kind startedAt finishedAt duration
          detailedStatus { detailsPath }
          stage { name }
          downstreamPipeline { iid project { fullPath } }
        }
      }
    }
  }
}`;

const lower = (s) => (s ? String(s).toLowerCase() : 'unknown');
const toRef = (p) => (p?.project?.fullPath ? { project: p.project.fullPath, iid: String(p.iid) } : null);
// Bridge jobs have no webPath; their details path points at the downstream pipeline.
const jobPath = (j) => j.webPath ?? j.detailedStatus?.detailsPath ?? null;
const keyOf = (ref) => `${ref.project}#${ref.iid}`;

function stub(reason, label, status = 'unknown', children = []) {
  return { kind: 'stub', reason, label, status, children };
}

export function normalizePipeline(raw, baseUrl) {
  const stages = raw.stages.nodes.map((s) => ({ name: s.name, jobs: [] }));
  const byStage = new Map(stages.map((s) => [s.name, s]));
  const seen = new Set();
  const triggers = [];

  for (const j of raw.jobs.nodes) {
    const stageName = j.stage?.name ?? '';
    const dedupeKey = `${stageName}\u0000${j.name}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    let stage = byStage.get(stageName);
    if (!stage) {
      stage = { name: stageName, jobs: [] };
      stages.push(stage);
      byStage.set(stageName, stage);
    }
    const isTrigger = j.kind === 'BRIDGE';
    stage.jobs.push({
      name: j.name,
      status: lower(j.status),
      webUrl: jobPath(j) ? baseUrl + jobPath(j) : null,
      isTrigger,
      childIndex: null,
      startedAt: j.startedAt ?? null,
      finishedAt: j.finishedAt ?? null,
      duration: j.duration ?? null,
    });
    if (isTrigger) {
      triggers.push({
        jobIndexPath: [stages.indexOf(stage), stage.jobs.length - 1],
        downstream: toRef(j.downstreamPipeline),
        status: lower(j.status),
        name: j.name,
      });
    }
  }

  // Children are drawn top to bottom in this order; it must match the order of the job rows.
  triggers.sort((x, y) => x.jobIndexPath[0] - y.jobIndexPath[0] || x.jobIndexPath[1] - y.jobIndexPath[1]);

  return {
    node: {
      kind: 'pipeline',
      id: raw.id,
      iid: String(raw.iid),
      project: raw.project.fullPath,
      ref: raw.ref,
      sha: raw.sha,
      status: lower(raw.status),
      createdAt: raw.createdAt,
      startedAt: raw.startedAt ?? null,
      finishedAt: raw.finishedAt ?? null,
      webUrl: baseUrl + raw.path,
      source: raw.source,
      stages,
      children: [],
    },
    upstream: toRef(raw.upstream),
    triggers,
  };
}

async function fetchRaw(client, ref) {
  const data = await client.graphql(PIPELINE_QUERY, { path: ref.project, iid: ref.iid });
  const raw = data?.project?.pipeline;
  if (!raw) return null;
  let jobs = raw.jobs;
  const nodes = [...jobs.nodes];
  while (jobs.pageInfo?.hasNextPage) {
    const next = await client.graphql(PIPELINE_QUERY, { path: ref.project, iid: ref.iid, after: jobs.pageInfo.endCursor });
    jobs = next?.project?.pipeline?.jobs;
    if (!jobs) break;
    nodes.push(...jobs.nodes);
  }
  return { ...raw, jobs: { ...raw.jobs, nodes } };
}

// `cache` can be shared by several chains of one refresh, so a pipeline is loaded once.
export async function buildChain(client, start, baseUrl, cache = new Map()) {
  const load = (ref) => {
    const k = keyOf(ref);
    if (!cache.has(k)) cache.set(k, fetchRaw(client, ref));
    return cache.get(k);
  };

  const startRaw = await load(start);
  if (!startRaw) throw new GitlabNotFoundError(`Pipeline ${start.project} #${start.iid} not found`);

  // Walk up to the root.
  let rootRaw = startRaw;
  let upstreamUnreadable = false;
  const upSeen = new Set([startRaw.id]);
  for (let i = 0; i < MAX_DEPTH; i += 1) {
    const up = toRef(rootRaw.upstream);
    if (!up) break;
    const upRaw = await load(up);
    if (!upRaw) {
      upstreamUnreadable = true;
      break;
    }
    if (upSeen.has(upRaw.id)) break;
    upSeen.add(upRaw.id);
    rootRaw = upRaw;
  }

  // Walk down from the root.
  const visited = new Set();
  const expand = async (raw, depth) => {
    visited.add(raw.id);
    const { node, triggers } = normalizePipeline(raw, baseUrl);
    // Children of one node load in parallel; the results keep the order of the trigger jobs.
    const children = await Promise.all(triggers.map(async (t) => {
      if (!t.downstream) {
        return t.status === 'success'
          ? stub('no-access', 'No access to the triggered pipeline', t.status)
          : stub('not-created', t.name, t.status);
      }
      if (depth + 1 > MAX_DEPTH) return stub('depth-limit', t.name, t.status);
      const childRaw = await load(t.downstream);
      if (!childRaw) return stub('no-access', 'No access to the triggered pipeline', t.status);
      if (visited.has(childRaw.id)) return stub('depth-limit', t.name, t.status);
      return expand(childRaw, depth + 1);
    }));
    triggers.forEach((t, i) => {
      const [si, ji] = t.jobIndexPath;
      node.stages[si].jobs[ji].childIndex = i;
    });
    node.children = children;
    return node;
  };

  let root = await expand(rootRaw, 0);
  const viaTriggerToken = rootRaw.source === 'trigger';
  const hiddenUpstream = ['pipeline', 'parent_pipeline'].includes(rootRaw.source) && !toRef(rootRaw.upstream);
  if (hiddenUpstream || upstreamUnreadable) {
    root = stub('upstream-hidden', 'Upstream pipeline is hidden from the token', 'unknown', [root]);
  }
  return { root, viaTriggerToken };
}
