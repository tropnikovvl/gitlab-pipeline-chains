// Pure layout functions shared by the page and the Node tests. No DOM here.

export const NODE_WIDTH = 200;
export const COLUMN_GAP = 80;
export const ROW_GAP = 16;
export const HEADER_H = 44;
export const STAGE_H = 14;
export const JOB_H = 16;
// Border 2, padding 12, a label line of 16 and two text lines of 15.
export const STUB_H = 60;
// One line per cloned repository (`node.uses`), right under the node header.
export const USES_H = 18;
// Arrows point at the middle of the target node's header.
const EDGE_TARGET_Y = HEADER_H / 2;

const jobCount = (node) => node.stages.reduce((n, s) => n + s.jobs.length, 0);

const usesHeight = (node) => (node.uses?.length ?? 0) * USES_H;

export function nodeHeight(node) {
  if (node.kind !== 'pipeline') return STUB_H;
  return HEADER_H + usesHeight(node) + node.stages.length * STAGE_H + jobCount(node) * JOB_H + 8;
}

// Vertical middle of the row of the job that points at children[childIndex].
function triggerRowY(node, childIndex) {
  let y = HEADER_H + usesHeight(node);
  for (const stage of node.stages) {
    y += STAGE_H;
    for (const job of stage.jobs) {
      if (job.childIndex === childIndex) return y + JOB_H / 2;
      y += JOB_H;
    }
  }
  return null;
}

export function layoutChain(root) {
  const boxes = [];
  const edges = [];
  const columnY = [];

  const place = (node, depth, minY) => {
    const h = nodeHeight(node);
    const y = Math.max(columnY[depth] ?? 0, minY);
    const box = { node, depth, x: depth * (NODE_WIDTH + COLUMN_GAP), y, w: NODE_WIDTH, h };
    columnY[depth] = y + h + ROW_GAP;
    boxes.push(box);
    node.children.forEach((child, i) => {
      const childBox = place(child, depth + 1, y);
      // A pipeline found through git clone hangs off its uses row; a triggered one off its trigger job.
      const clone = Boolean(child.viaClone);
      let rowY = null;
      if (clone) rowY = HEADER_H + child.useIndex * USES_H + USES_H / 2;
      else if (node.kind === 'pipeline') rowY = triggerRowY(node, i);
      edges.push({
        x1: box.x + NODE_WIDTH,
        y1: box.y + (rowY ?? h / 2),
        x2: childBox.x,
        y2: childBox.y + EDGE_TARGET_Y,
        dashed: child.kind === 'stub',
        clone,
      });
    });
    return box;
  };

  place(root, 0, 0);
  const width = Math.max(...boxes.map((b) => b.x + b.w));
  const height = Math.max(...boxes.map((b) => b.y + b.h));
  return { width, height, boxes, edges };
}

const shortName = (project) => project.split('/').pop();

// GitLab shows the pipeline id (the last segment of its URL), not the project-scoped iid.
export function pipelineNumber(node) {
  const m = /\/pipelines\/(\d+)/.exec(node.webUrl ?? '');
  return m ? m[1] : String(node.iid);
}

export function summarizeChain(root) {
  let pipelines = 0;
  let failed = 0;
  const levels = [];
  const walk = (node, depth) => {
    // A cloned repository's pipeline is shown, but its result is not the result of this chain.
    if (node.viaClone) return;
    if (node.kind === 'pipeline') {
      pipelines += 1;
      if (node.status === 'failed') failed += 1;
      (levels[depth] ??= []).push(`${shortName(node.project)} #${pipelineNumber(node)}`);
    }
    for (const c of node.children) walk(c, node.kind === 'pipeline' ? depth + 1 : depth);
  };
  walk(root, 0);
  const line = levels.filter(Boolean).map((l) => l.join(', ')).join(' → ');
  return { pipelines, failed, line };
}

// The status that the page draws for a pipeline. GitLab gives `manual` to a pipeline that waits for a
// blocking manual job (a manual job inside `rules:` blocks by default), also after a good deploy.
// Such a pipeline is drawn as passed when a job succeeded and no job failed. A failed job with
// `allowFailure: true` does not count; an unknown `allowFailure` (null) does.
export function pipelineStatus(node) {
  if (node.status !== 'manual') return node.status;
  const jobs = node.stages.flatMap((s) => s.jobs);
  const failed = jobs.some((j) => j.status === 'failed' && j.allowFailure !== true);
  return !failed && jobs.some((j) => j.status === 'success') ? 'success' : node.status;
}

// The status icon of a ↳ clone line. The commit's pipeline from the lookup has no jobs, so a drawn
// clone node gives the status when there is one.
export function depStatus(dep, cloneNode) {
  if (cloneNode) return pipelineStatus(cloneNode);
  return dep.pipeline?.status ?? null;
}

// The label of a job that did not run: { short, full } or null. `short` goes in the job line,
// `full` in its tooltip. GitLab does not give the `rules: if:` condition, so the label names only
// what the job waits for.
export function jobWaitLabel(node, stageIndex, job) {
  if (job.status === 'manual') {
    if (job.allowFailure === false) return { short: 'blocks', full: 'not started: waits for a manual start and blocks the pipeline' };
    if (job.allowFailure === true) return { short: 'optional', full: 'not started: optional, waits for a manual start' };
    return { short: 'manual', full: 'not started: waits for a manual start' };
  }
  if (job.status === 'scheduled' && job.scheduledAt) {
    const at = new Date(job.scheduledAt);
    return {
      short: `at ${at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`,
      full: `not started: starts at ${at.toLocaleString('en-GB')}`,
    };
  }
  if (job.status === 'created') {
    // Jobs of later stages stay `created` while a blocking manual job of an earlier stage waits.
    const blocking = node.stages.slice(0, stageIndex).flatMap((s) => s.jobs)
      .filter((j) => j.status === 'manual' && j.allowFailure === false);
    if (blocking.length) return { short: 'waits', full: `not started: waits for ${blocking.map((j) => j.name).join(', ')}` };
  }
  return null;
}

function rootPipeline(node) {
  if (node.kind === 'pipeline') return node;
  for (const c of node.children) {
    const p = rootPipeline(c);
    if (p) return p;
  }
  return null;
}

// Status counts of the lanes under a group, subgroup or active-branches header.
// A lane error counts as failed, and so does a lane with a failed pipeline anywhere in its chain
// (pipelines of cloned repositories excluded). Otherwise the root pipeline gives the status.
// Every active GitLab status counts as running. Lanes in `duplicates` (shown in another lane) are not drawn
// and do not count.
// A `manual` root with passed jobs counts as passed (pipelineStatus).
// A lane without a pipeline (a project with no pipeline history) and a lane that waits for a manual job
// with nothing passed do not count: "all passed" means that every other lane passed, and at least one did.
const RUNNING_STATUSES = new Set(['running', 'pending', 'created', 'waiting_for_resource', 'preparing', 'scheduled', 'canceling']);
export function countMemberStatus(members, duplicates = new Map()) {
  const laneStatus = (e) => {
    if (e.error) return 'failed';
    if (!e.chain) return null;
    if (summarizeChain(e.chain).failed) return 'failed';
    const root = rootPipeline(e.chain);
    return root ? pipelineStatus(root) : undefined;
  };
  const statuses = members
    .filter((e) => !duplicates.has(e.watch?.id))
    .map(laneStatus)
    .filter((s) => s && s !== 'manual');
  const count = (pred) => statuses.filter(pred).length;
  return {
    failed: count((s) => s === 'failed'),
    running: count((s) => RUNNING_STATUSES.has(s)),
    canceled: count((s) => s === 'canceled'),
    skipped: count((s) => s === 'skipped'),
    success: count((s) => s === 'success'),
    allPassed: statuses.length > 0 && statuses.every((s) => s === 'success'),
  };
}

// Texts of the header status summary, in order: passed first, then failed, running, canceled, skipped.
// A zero count is left out.
export function memberStatusParts(counts) {
  const parts = [];
  if (counts.success) {
    parts.push({ status: 'success', text: counts.allPassed ? `all passed (${counts.success})` : `${counts.success} passed` });
  }
  for (const status of ['failed', 'running', 'canceled', 'skipped']) {
    if (counts[status]) parts.push({ status, text: `${counts[status]} ${status}` });
  }
  return parts;
}

// Lanes whose chains start at the same root pipeline show the same picture.
// Returns Map(duplicate watch id -> kept watch id). The kept lane is the one that watches
// the root pipeline's project, or else the first one.
export function findDuplicates(entries) {
  const byRoot = new Map();
  for (const e of entries) {
    const root = e.chain ? rootPipeline(e.chain) : null;
    if (!root) continue;
    if (!byRoot.has(root.id)) byRoot.set(root.id, { root, entries: [] });
    byRoot.get(root.id).entries.push(e);
  }
  const duplicates = new Map();
  for (const { root, entries: same } of byRoot.values()) {
    if (same.length < 2) continue;
    const kept = same.find((e) => e.watch.project === root.project) ?? same[0];
    for (const e of same) if (e !== kept) duplicates.set(e.watch.id, kept.watch.id);
  }
  return duplicates;
}

// Path of the subgroup that holds a project, relative to the watched group. Empty for direct projects.
export function subgroupOf(project, groupPath) {
  const inner = project.slice(groupPath.length + 1);
  const cut = inner.lastIndexOf('/');
  return cut < 0 ? '' : inner.slice(0, cut);
}

// The members of one group as a tree of subgroups, like the group tree in GitLab.
// A node holds its own projects (sorted by path) and its child subgroups (sorted by name).
export function buildGroupTree(entries, groupPath) {
  const root = { name: '', path: '', entries: [], children: [] };
  const index = new Map([['', root]]);
  const nodeFor = (path) => {
    if (index.has(path)) return index.get(path);
    const cut = path.lastIndexOf('/');
    const parent = nodeFor(cut < 0 ? '' : path.slice(0, cut));
    const node = { name: path.slice(cut + 1), path, entries: [], children: [] };
    parent.children.push(node);
    index.set(path, node);
    return node;
  };
  for (const e of entries) nodeFor(subgroupOf(e.watch.project, groupPath)).entries.push(e);
  const sortNode = (node) => {
    node.entries.sort((a, b) => a.watch.project.localeCompare(b.watch.project));
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    node.children.forEach(sortNode);
  };
  sortNode(root);
  return root;
}

// All entries of a node and of every subgroup under it.
export function treeEntries(node) {
  return [...node.entries, ...node.children.flatMap(treeEntries)];
}

// ---------- sorting ----------

export const SORT_MODES = ['added', 'newest', 'problems', 'name'];

// rank: 0 failed or broken, 1 running or waiting, 2 everything else.
const statusRank = (status) => {
  if (status === 'failed') return 0;
  if (status === 'running' || status === 'pending' || status === 'created' || status === 'preparing') return 1;
  return 2;
};

export function entrySortKey(entry) {
  const root = entry.chain ? rootPipeline(entry.chain) : null;
  return {
    time: root?.createdAt ? Date.parse(root.createdAt) : 0,
    rank: entry.error ? 0 : statusRank(root?.status),
    // Branch lanes of one project differ only by branch, so they sort by the branch name.
    // The header of an active-branches project without lanes has no branch: it sorts by the project.
    name: (entry.watch.parent && entry.watch.ref.name ? entry.watch.ref.name : entry.watch.project.split('/').pop()).toLowerCase(),
  };
}

// A group or subgroup sorts by its newest member and its worst status.
export function groupSortKey(name, entries) {
  const keys = entries.map(entrySortKey);
  return {
    time: Math.max(0, ...keys.map((k) => k.time)),
    rank: Math.min(2, ...keys.map((k) => k.rank)),
    name: name.toLowerCase(),
  };
}

export function compareSortKeys(mode, a, b) {
  const byName = a.name.localeCompare(b.name);
  if (mode === 'newest') return b.time - a.time || byName;
  if (mode === 'problems') return a.rank - b.rank || b.time - a.time || byName;
  if (mode === 'name') return byName;
  return 0;
}

// "added" keeps the given order; the other modes return a sorted copy.
export function sortEntries(entries, mode) {
  if (!SORT_MODES.includes(mode) || mode === 'added') return entries;
  return [...entries].sort((a, b) => compareSortKeys(mode, entrySortKey(a), entrySortKey(b)));
}

// Sorts a group tree in place on every level and returns it. "added" keeps the name order.
export function sortTree(node, mode) {
  if (mode === 'added' || !SORT_MODES.includes(mode)) return node;
  node.entries = sortEntries(node.entries, mode);
  node.children.sort((a, b) => compareSortKeys(mode, groupSortKey(a.name, treeEntries(a)), groupSortKey(b.name, treeEntries(b))));
  node.children.forEach((c) => sortTree(c, mode));
  return node;
}

// ---------- durations ----------

// 42s, 3m 12s, 1h 4m. Empty for an unknown duration.
export function formatDuration(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '';
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// Seconds from start to finish; while it still runs, from start to now. Null before the start.
export function elapsed(startedAt, finishedAt, now = Date.now()) {
  if (!startedAt) return null;
  const end = finishedAt ? Date.parse(finishedAt) : now;
  return Math.max(0, Math.round((end - Date.parse(startedAt)) / 1000));
}

// ---------- search ----------

function chainNodes(node) {
  return [node, ...node.children.flatMap(chainNodes)];
}

// Text a lane can be found by: watched project and ref, group, and every pipeline of its chain
// (project, ref, status, cloned repository and branch), so "deploy" also finds the lane that shows deploy inside its chain.
function searchText(entry) {
  const { watch } = entry;
  const parts = [watch.project, watch.group?.path, watch.ref?.name, watch.ref?.type === 'latest-tag' ? 'latest tag' : null];
  if (entry.chain) {
    for (const n of chainNodes(entry.chain)) {
      if (n.kind === 'pipeline') {
        parts.push(n.project, n.ref, n.status);
        for (const u of n.uses ?? []) parts.push(u.project, u.branch);
      }
      else parts.push(n.label);
    }
  }
  if (entry.error) parts.push(entry.error);
  return parts.filter(Boolean).join('\n').toLowerCase();
}

// Every word of the query must appear somewhere in the lane's text. An empty query matches all.
export function matchesSearch(entry, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = searchText(entry);
  return words.every((w) => text.includes(w));
}
