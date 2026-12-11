import { projectId } from './gitlab-client.js';

const MAX_EVENT_PAGES = 10;

const toRef = (project, p) => (p ? { project, iid: String(p.iid) } : null);

async function latestBranchPipeline(client, project, branch) {
  const list = await client.rest(`/projects/${projectId(project)}/pipelines`, {
    ref: branch, order_by: 'id', sort: 'desc', per_page: 1,
  });
  return toRef(project, list[0]);
}

// The latest tag is the newest tag creation in the project's push events. Pipelines cannot
// tell this: `scope=tags` returns only the newest pipeline of each tag, and a rerun of an old
// tag is newer than the first pipeline of a new tag. Tags removed later are skipped.
async function latestTagName(client, project) {
  const removed = new Set();
  let page = 1;
  for (let i = 0; i < MAX_EVENT_PAGES && page; i += 1) {
    const { data, nextPage } = await client.restPage(`/projects/${projectId(project)}/events`, {
      action: 'pushed', per_page: 100, page,
    });
    for (const e of data) {
      const push = e.push_data;
      if (push?.ref_type !== 'tag') continue;
      if (push.action === 'removed') removed.add(push.ref);
      else if (push.action === 'created' && !removed.has(push.ref)) return push.ref;
    }
    page = nextPage;
  }
  // No tag events, for example older than the event retention: use the tag with the newest commit.
  const tags = await client.rest(`/projects/${projectId(project)}/repository/tags`, {
    order_by: 'updated', sort: 'desc', per_page: 1,
  });
  return tags[0]?.name ?? null;
}

async function tagPipeline(client, project, tag) {
  const list = await client.rest(`/projects/${projectId(project)}/pipelines`, {
    ref: tag, scope: 'tags', order_by: 'id', sort: 'desc', per_page: 1,
  });
  return toRef(project, list[0]);
}

async function latestTagPipeline(client, project) {
  const tag = await latestTagName(client, project);
  return tag === null ? null : tagPipeline(client, project, tag);
}

export async function findLatestPipeline(client, watch) {
  if (watch.ref.type === 'branch') return latestBranchPipeline(client, watch.project, watch.ref.name);
  if (watch.ref.type === 'latest-tag') return latestTagPipeline(client, watch.project);
  if (watch.ref.type === 'tag') return tagPipeline(client, watch.project, watch.ref.name);
  throw new Error(`Unknown watch type: ${watch.ref.type}`);
}
