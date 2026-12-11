import { projectId } from './gitlab-client.js';

const MAX_EVENT_PAGES = 10;

// The latest tag is the newest tag creation in the project's push events. Pipelines cannot
// tell this: `scope=tags` returns only the newest pipeline of each tag, and a rerun of an old
// tag is newer than the first pipeline of a new tag. Tags removed later are skipped.
export async function latestTagName(client, project) {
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

const TAG_NAME_TTL_MS = 300_000;

// Keeps the latest tag name of each project for ttlMs. A failed read is not kept.
export function createTagNames({ client, ttlMs = TAG_NAME_TTL_MS, now = Date.now }) {
  const cache = new Map();
  return {
    get(project) {
      const hit = cache.get(project);
      if (hit && now() - hit.at < ttlMs) return hit.name;
      const name = latestTagName(client, project);
      cache.set(project, { at: now(), name });
      name.catch(() => { if (cache.get(project)?.name === name) cache.delete(project); });
      return name;
    },
    clear() {
      cache.clear();
    },
  };
}
