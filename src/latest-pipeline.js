import { projectId } from './gitlab-client.js';

const MAX_TAG_PAGES = 50;

export function createTagCache() {
  return new Map();
}

export function mergeTagDates(earliest, pipelines) {
  for (const p of pipelines) {
    const prev = earliest.get(p.ref);
    if (prev === undefined || Date.parse(p.created_at) < Date.parse(prev)) {
      earliest.set(p.ref, p.created_at);
    }
  }
}

export function pickLatestTag(earliest) {
  let best = null;
  let bestTime = -Infinity;
  for (const [tag, date] of earliest) {
    const t = Date.parse(date);
    if (t > bestTime) {
      best = tag;
      bestTime = t;
    }
  }
  return best;
}

const toRef = (project, p) => (p ? { project, iid: String(p.iid) } : null);

async function latestBranchPipeline(client, project, branch) {
  const list = await client.rest(`/projects/${projectId(project)}/pipelines`, {
    ref: branch, order_by: 'id', sort: 'desc', per_page: 1,
  });
  return toRef(project, list[0]);
}

async function latestTagPipeline(client, project, tagCache) {
  let entry = tagCache.get(project);
  if (!entry) {
    entry = { complete: false, earliest: new Map() };
    tagCache.set(project, entry);
  }
  const path = `/projects/${projectId(project)}/pipelines`;
  const query = (page) => ({ scope: 'tags', order_by: 'id', sort: 'desc', per_page: 100, page });

  if (!entry.complete) {
    let page = 1;
    for (let i = 0; i < MAX_TAG_PAGES && page; i += 1) {
      const { data, nextPage } = await client.restPage(path, query(page));
      mergeTagDates(entry.earliest, data);
      page = nextPage;
    }
    entry.complete = true;
  } else {
    const { data } = await client.restPage(path, query(1));
    mergeTagDates(entry.earliest, data);
  }

  const tag = pickLatestTag(entry.earliest);
  if (tag === null) return null;
  const list = await client.rest(path, { ref: tag, scope: 'tags', order_by: 'id', sort: 'desc', per_page: 1 });
  return toRef(project, list[0]);
}

export async function findLatestPipeline(client, watch, tagCache) {
  if (watch.ref.type === 'branch') return latestBranchPipeline(client, watch.project, watch.ref.name);
  if (watch.ref.type === 'latest-tag') return latestTagPipeline(client, watch.project, tagCache);
  throw new Error(`Unknown watch type: ${watch.ref.type}`);
}
