import { GitlabNotFoundError } from './gitlab-client.js';
import { runBatched, aliasErrors } from './lookup.js';

const MAX_DEPTH = 10;

// Statuses in which a pipeline or a trigger can still change on its own. `manual` waits for a person.
export const ACTIVE_STATUSES = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled', 'canceling']);

// Batch sizes, measured on gitlab.com on 2026-12-11 (complexity limit 250 with a token):
// 25 probe aliases cost 28; 4 full pipelines with 100 jobs cost 247 (with allowFailure and scheduledAt).
export const PROBE_BATCH = 25;
export const DETAIL_BATCH = 4;

// A finished chain is reused without a probe for this long. Clone deps check branch heads as often.
export const FINISHED_RECHECK_MS = 300_000;

const pipelineFields = (jobsArgs) => `
      id iid status ref refPath sha createdAt updatedAt startedAt finishedAt path source
      project { fullPath }
      upstream { iid project { fullPath } }
      stages { nodes { name } }
      jobs(${jobsArgs}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          name status webPath kind startedAt finishedAt duration allowFailure scheduledAt
          detailedStatus { detailsPath }
          stage { name }
          downstreamPipeline { iid project { fullPath } }
        }
      }`;

// One pipeline; used for the next pages of jobs over 100.
export const PIPELINE_QUERY = `
query Pipeline($path: ID!, $iid: ID!, $after: String) {
  project(fullPath: $path) {
    pipeline(iid: $iid) {${pipelineFields('retried: false, first: 100, after: $after')}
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
      // The page derives the labels of jobs that did not run from these two fields.
      allowFailure: j.allowFailure ?? null,
      scheduledAt: j.scheduledAt ?? null,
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
      // GraphQL has no `tag` field on Pipeline. refPath is `refs/tags/<name>` for a tag pipeline.
      tag: String(raw.refPath ?? '').startsWith('refs/tags/'),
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

// refs: [{ project, iid }] -> { query, variables } with aliases `${prefix}0`, ... and $p0, $i0, ...
function pipelinesQuery(name, prefix, refs, fields, fragment = '') {
  const params = [];
  const lines = [];
  const variables = {};
  refs.forEach((ref, i) => {
    params.push(`$p${i}: ID!`, `$i${i}: ID!`);
    lines.push(`${prefix}${i}: project(fullPath: $p${i}) { pipeline(iid: $i${i}) { ${fields} } }`);
    variables[`p${i}`] = ref.project;
    variables[`i${i}`] = ref.iid;
  });
  return { query: `query ${name}(${params.join(', ')}) {\n${lines.join('\n')}\n}${fragment}`, variables };
}

// Reads the result of one alias: its pipeline, null when GitLab has none, or { error }.
function aliasResults(refs, prefix, data, errors) {
  const { byIndex, general } = aliasErrors(errors, prefix);
  const out = new Map();
  refs.forEach((ref, i) => {
    const pipeline = data?.[`${prefix}${i}`]?.pipeline ?? null;
    if (byIndex.has(i)) out.set(ref.key, { error: byIndex.get(i) });
    else if (!pipeline && general) out.set(ref.key, { error: general });
    else out.set(ref.key, pipeline);
  });
  return out;
}

const withKeys = (refs) => refs.map((r) => ({ ...r, key: keyOf(r) }));

// The cheap check of known pipelines: Map<key, { iid, status, updatedAt, upstream } | null | { error }>.
export function probePipelines(client, refs, { batch = PROBE_BATCH } = {}) {
  return runBatched(withKeys(refs), batch, async (chunk) => {
    const { query, variables } = pipelinesQuery('Probe', 'q', chunk, 'iid status updatedAt upstream { iid project { fullPath } }');
    const { data, errors } = await client.graphqlPartial(query, variables);
    return aliasResults(chunk, 'q', data, errors);
  });
}

// Full pipelines with stages and jobs: Map<key, raw | null | { error }>. Jobs over 100 load page by page.
export function loadDetails(client, refs, { batch = DETAIL_BATCH } = {}) {
  return runBatched(withKeys(refs), batch, async (chunk) => {
    const fragment = `\nfragment PipelineFields on Pipeline {${pipelineFields('retried: false, first: 100')}\n}`;
    const { query, variables } = pipelinesQuery('Details', 'd', chunk, '...PipelineFields', fragment);
    const { data, errors } = await client.graphqlPartial(query, variables);
    const out = aliasResults(chunk, 'd', data, errors);
    await Promise.all(chunk.map(async (ref) => {
      const raw = out.get(ref.key);
      if (raw && !raw.error && raw.jobs?.pageInfo?.hasNextPage) out.set(ref.key, await moreJobs(client, ref, raw));
    }));
    return out;
  });
}

async function moreJobs(client, ref, raw) {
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

// Collects calls made in one turn of the event loop and runs them as one batch.
// run(refs) -> Map<key, value | { error }>
function batchQueue(run) {
  let pending = null;
  return (ref) => new Promise((resolve, reject) => {
    if (!pending) {
      pending = [];
      const batch = pending;
      setImmediate(async () => {
        pending = null;
        let results;
        try {
          results = await run(batch.map((b) => b.ref));
        } catch (e) {
          for (const b of batch) b.reject(e);
          return;
        }
        for (const b of batch) {
          const v = results.get(keyOf(b.ref));
          if (v?.error) b.reject(v.error);
          else b.resolve(v ?? null);
        }
      });
    }
    pending.push({ ref, resolve, reject });
  });
}

// The pipelines of one refresh, shared by all its lanes. get(ref) loads each pipeline once.
// A finished pipeline in `cache` is probed and reused if its updatedAt did not change.
// A running one, a new one, or any pipeline with `force`, is loaded in full: GitLab does not
// change a pipeline's updatedAt for every job change inside a running pipeline.
// Calls of all lanes in one turn of the event loop go into batched queries.
// ref.updatedAt, if known (from the start lookup), replaces the probe.
export function createPipelineSource({ client, cache = null, force = false }) {
  const memo = new Map();
  const probe = batchQueue((refs) => probePipelines(client, refs));
  const details = batchQueue((refs) => loadDetails(client, refs));
  const loadFull = async (ref, key) => {
    const raw = await details(ref);
    if (raw && cache) cache.set(key, { updatedAt: raw.updatedAt, raw });
    return raw;
  };
  return {
    get(ref) {
      const key = keyOf(ref);
      if (!memo.has(key)) {
        memo.set(key, (async () => {
          const hit = force ? null : cache?.get(key);
          if (!hit || ACTIVE_STATUSES.has(lower(hit.raw.status))) return loadFull(ref, key);
          const updatedAt = ref.updatedAt ?? (await probe(ref))?.updatedAt;
          if (updatedAt === undefined) return null;
          return updatedAt === hit.updatedAt ? hit.raw : loadFull(ref, key);
        })());
      }
      return memo.get(key);
    },
  };
}

// Every pipeline of a chain tree, root first. The next build probes them together.
export function chainRefs(root) {
  const out = [];
  const walk = (n) => {
    // A clone child loads on its own in the deps stage; it is not part of the trigger chain.
    if (n.viaClone) return;
    if (n.kind === 'pipeline') out.push({ project: n.project, iid: n.iid });
    n.children?.forEach(walk);
  };
  if (root) walk(root);
  return out;
}

// `source` is shared by the chains of one refresh, so a pipeline is loaded once.
// `known` lists the pipelines of this lane's last chain; they are probed in the first batch.
export async function buildChain(client, start, baseUrl, source = createPipelineSource({ client }), { known = [] } = {}) {
  const load = (ref) => source.get(ref);
  // The start goes first, so its updatedAt from the lookup is used in place of a probe.
  const startPromise = load(start);
  for (const ref of known) load(ref).catch(() => {});

  const startRaw = await startPromise;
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
      if (visited.has(childRaw.id)) return stub('duplicate', t.name, t.status);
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

// Puts the pipelines that a node's clone jobs cloned in front of its children, in place of the
// last ones. clones: [{ node, useIndex }], useIndex is the index of the dep in node.uses.
// They go first because the uses rows sit above the jobs, so the arrows do not cross.
// The trigger jobs keep pointing at their children: their childIndex moves with them.
export function setCloneChildren(node, clones) {
  const before = node.children.filter((c) => c.viaClone).length;
  const shift = clones.length - before;
  node.children = [
    ...clones.map(({ node: child, useIndex }) => Object.assign(child, { viaClone: true, useIndex })),
    ...node.children.filter((c) => !c.viaClone),
  ];
  if (shift === 0) return;
  for (const stage of node.stages ?? []) {
    for (const job of stage.jobs) if (job.childIndex !== null && job.childIndex !== undefined) job.childIndex += shift;
  }
}
