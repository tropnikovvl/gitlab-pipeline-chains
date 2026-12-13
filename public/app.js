import {
  layoutChain, summarizeChain, countMemberStatus, memberStatusParts, pipelineNumber, findDuplicates, buildGroupTree, treeEntries,
  SORT_MODES, entrySortKey, groupSortKey, compareSortKeys, sortTree, formatDuration, elapsed, matchesSearch,
  pipelineStatus, jobWaitLabel, depStatus,
} from './layout.js';

// Lane order: a view setting kept in localStorage.
const sortMode = () => (SORT_MODES.includes(localStorage.getItem('sortMode')) ? localStorage.getItem('sortMode') : 'added');

const DEFAULT_INTERVAL_SEC = 30;
const SVG_NS = 'http://www.w3.org/2000/svg';
// Arrow colors: blue for a trigger, violet for a pipeline found through git clone.
const TRIGGER_COLOR = '#0969da';
const CLONE_COLOR = '#8250df';

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style') Object.assign(node.style, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const ICONS = {
  success: '✓', failed: '✗', running: '◐', pending: '◐',
  canceled: '⊘', skipped: '○', manual: '▶', created: '○', scheduled: '◷',
};
const icon = (status) => ICONS[status] ?? '○';
const statusClass = (status) =>
  ['success', 'failed', 'running', 'pending'].includes(status) ? `st-${status}` : 'st-other';
// The icon carries the status color. Link text inside nodes keeps the normal text color.
const iconEl = (status) => el('span', { class: `icon ${statusClass(status)}` }, icon(status));

function timeAgo(iso) {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

const isCollapsed = (id) => localStorage.getItem(`collapsed:${id}`) === '1';
function setCollapsed(id, value) {
  if (value) localStorage.setItem(`collapsed:${id}`, '1');
  else localStorage.removeItem(`collapsed:${id}`);
}

function refLabel(watch) {
  if (watch.ref.type === 'latest-tag') return 'latest tag';
  if (watch.ref.type === 'active-branches') return 'all active branches';
  return watch.ref.name;
}

function firstPipeline(node) {
  if (node.kind === 'pipeline') return node;
  for (const c of node.children) {
    const p = firstPipeline(c);
    if (p) return p;
  }
  return null;
}

// ---------- graph ----------

function refreshButton(watchId, cls, label) {
  return el('button', {
    type: 'button', class: `refresh-button ${cls}`.trim(), title: 'Refresh this chain now',
    onclick: () => refreshLane(watchId),
  }, el('span', { class: 'spin-icon' }, '↻'), label);
}

// ---------- refresh indicator ----------

// While a request waits for the server, its refresh buttons are disabled at once: a full refresh
// (page load, auto refresh, global button) disables every refresh button, a lane refresh disables
// the buttons of that lane. Lanes also get the class "refreshing" (spinning ↻, faded graph), but only
// after BUSY_DELAY_MS, so fast answers from the server cache do not blink.
const BUSY_DELAY_MS = 200;
const pending = { all: 0, lanes: new Map() };
const shown = { all: 0, lanes: new Map() };

const count = (state, watchId) => state.all + (watchId ? state.lanes.get(watchId) ?? 0 : 0);

function applyBusy() {
  const top = document.querySelector('.top');
  top.classList.toggle('refreshing', shown.all > 0);
  $('refresh-all').disabled = pending.all > 0;
  for (const lane of document.querySelectorAll('.lane[data-watch]')) {
    const id = lane.dataset.watch;
    lane.classList.toggle('refreshing', count(shown, id) > 0);
    const locked = count(pending, id) > 0;
    for (const button of lane.querySelectorAll('.refresh-button')) button.disabled = locked;
  }
}

function bump(state, watchId, delta) {
  if (watchId === null) state.all += delta;
  else state.lanes.set(watchId, (state.lanes.get(watchId) ?? 0) + delta);
  applyBusy();
}

async function showBusy(watchId, task) {
  bump(pending, watchId, 1);
  let visible = false;
  const timer = setTimeout(() => { visible = true; bump(shown, watchId, 1); }, BUSY_DELAY_MS);
  try {
    return await task();
  } finally {
    clearTimeout(timer);
    if (visible) bump(shown, watchId, -1);
    bump(pending, watchId, -1);
  }
}

// Duration of a pipeline or job. While it runs, data-since lets the clock below count up every second.
function durationEl(item, cls = 'duration') {
  const running = item.startedAt && !item.finishedAt;
  return el('span', {
    class: cls,
    'data-since': running ? item.startedAt : null,
    title: item.startedAt ? `started ${new Date(item.startedAt).toLocaleString('en-GB')}` : 'not started',
  }, item.startedAt ? formatDuration(elapsed(item.startedAt, item.finishedAt)) : (cls === 'duration' ? 'not started' : ''));
}

setInterval(() => {
  for (const span of document.querySelectorAll('[data-since]')) {
    span.textContent = formatDuration(elapsed(span.dataset.since, null));
  }
}, 1000);

function renderPipelineNode(node, watchId) {
  // A pipeline found through git clone shows what the clone took: the ref and the commit, which
  // can differ from the ref its own pipeline ran on (main for the same commit, for example).
  const c = node.cloned;
  const status = pipelineStatus(node);
  const head = el('div', { class: 'node-head' },
    refreshButton(watchId, 'node-refresh', ''),
    // Nodes show the project name; the full path is in the tooltip.
    el('a', {
      class: 'repo', href: node.webUrl, target: '_blank', rel: 'noopener',
      // A `manual` pipeline with passed jobs is drawn as passed; the tooltip keeps the GitLab status.
      title: status === node.status ? node.project : `${node.project}\nGitLab status: ${node.status}`,
    }, iconEl(status), ` ${node.project.split('/').pop()}`),
    c ? changedBadge(c) : null,
    // The commit SHA moved to the tooltip to make room for the duration.
    c
      ? el('span', { class: 'meta', title: `${cloneTitle(c)}\npipeline #${pipelineNumber(node)} ran on ${node.ref}` },
        `#${pipelineNumber(node)} · ${c.branch} · `, durationEl(node), ` · ${timeAgo(node.createdAt)}`)
      : el('span', { class: 'meta', title: `commit ${node.sha}` },
        `#${pipelineNumber(node)} · ${node.ref} · `, durationEl(node), ` · ${timeAgo(node.createdAt)}`));
  const body = node.stages.flatMap((stage, stageIndex) => [
    el('div', { class: 'stage' }, stage.name),
    ...stage.jobs.map((job) => {
      // A job that did not run says why: a short label in the line, the full text in the tooltip.
      const wait = jobWaitLabel(node, stageIndex, job);
      return el(job.webUrl ? 'a' : 'span', {
        class: `job${job.isTrigger ? ' trigger' : ''}`,
        href: job.webUrl, target: '_blank', rel: 'noopener',
        title: wait ? `${job.name}: ${job.status}\n${wait.full}` : `${job.name}: ${job.status}`,
      }, el('span', { class: 'job-name' }, iconEl(job.status), ` ${job.name}${job.isTrigger ? ' ⇢' : ''}`),
      wait ? el('span', { class: 'job-wait' }, wait.short) : null,
      job.isTrigger ? null : durationEl(job, 'job-time'));
    }),
  ]);
  return [head, ...(node.uses ?? []).map((dep, i) => renderUses(dep, node.children.find((ch) => ch.viaClone && ch.useIndex === i) ?? null)), ...body];
}

// A repository that the clone job of this pipeline cloned: `↳ conf · v2 @ c0ffee00`.
// "changed after deploy": a short mark, a long badge leaves no room in a 200 px node.
const changedBadge = (dep) => (dep.changedAfter
  ? el('span', { class: 'badge', title: 'changed after deploy: the branch has newer commits' }, '⚠') : null);

// The tooltip of a clone: what git clone took and how sure the page is about it.
function cloneTitle(dep) {
  const time = (iso) => new Date(iso).toLocaleString('en-GB');
  return [`clones ${dep.project} ${dep.refType === 'tag' ? 'tag' : 'branch'} ${dep.branch}`, `commit ${dep.sha}`,
    dep.pushedAt ? `pushed ${time(dep.pushedAt)}` : null,
    dep.nearPushAt ? `a push at ${time(dep.nearPushAt)} came within 10 s of the clone start: the clone may have the newer commit` : null,
    // Without a push event the commit is the last one by date: a rebase can make it wrong.
    dep.exact || dep.nearPushAt ? null : `picked by commit date${dep.committedAt ? ` (${time(dep.committedAt)})` : ''}: no push event found`,
    // A failed check must not read as "no pipeline" or as "the branch did not move".
    dep.checkError ? `could not check the commit pipeline and the branch head: ${dep.checkError}` : null,
    dep.changedAfter ? 'the branch has newer commits' : null].filter(Boolean).join('\n');
}

// cloneNode: the cloned pipeline drawn as a node (or null), which shows the ref, the commit and ⚠, so the
// line keeps only the repo where the arrow starts. Without a node the line shows all of it.
function renderUses(dep, cloneNode = null) {
  const withNode = Boolean(cloneNode);
  const repo = dep.project ? dep.project.split('/').pop() : null;
  if (dep.problem) {
    // The problem goes first: a narrow node cuts the end of the line.
    const title = [dep.problem, dep.project ? `clones ${dep.project}` : null, dep.branch ? `branch ${dep.branch}` : null].filter(Boolean).join('\n');
    return el('span', { class: 'uses problem', title }, `↳ ${[dep.problem, repo, dep.branch].filter(Boolean).join(' · ')}`);
  }
  const pipelineLine = dep.checkError ? null : (dep.pipeline ? `pipeline of the commit: ${dep.pipeline.status}` : 'the commit has no pipeline');
  const title = [cloneTitle(dep), pipelineLine].filter(Boolean).join('\n');
  return el(dep.commitUrl ? 'a' : 'span', { class: 'uses', href: dep.commitUrl, target: '_blank', rel: 'noopener', title },
    dep.pipeline ? iconEl(depStatus(dep, cloneNode)) : null,
    el('span', { class: 'uses-text' }, withNode ? `↳ ${repo}` : `↳ ${repo} · ${dep.branch} @ ${dep.sha.slice(0, 8)}`),
    withNode ? null : changedBadge(dep));
}

const STUB_TEXT = {
  'not-created': (n) => `not started (${n.status})`,
  'no-access': () => 'the token cannot see this project',
  'upstream-hidden': () => 'linked, but hidden from the token',
  'depth-limit': () => 'chain is deeper than 10 levels',
  duplicate: () => 'already drawn in this chain',
};

function stubTitle(node) {
  const text = STUB_TEXT[node.reason]?.(node);
  return text ? `${node.label}: ${text}` : node.label;
}

function renderStubNode(node) {
  return [
    el('span', { class: 'label' }, iconEl(node.status), ` ${node.label}`),
    el('span', { class: 'meta' }, STUB_TEXT[node.reason]?.(node) ?? ''),
  ];
}

function renderGraph(root, watchId) {
  const layout = layoutChain(root);
  const inner = el('div', { class: 'graph-inner', style: { width: `${layout.width}px`, height: `${layout.height}px` } });

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', layout.width);
  svg.setAttribute('height', layout.height);
  const defs = document.createElementNS(SVG_NS, 'defs');
  // userSpaceOnUse keeps the head at 9 px; with the default units it grows with the stroke width.
  const marker = (id, color) => `<marker id="${id}" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" refX="9" refY="4.5" orient="auto">`
    + `<path d="M0,0 L9,4.5 L0,9 z" fill="${color}"/></marker>`;
  defs.innerHTML = marker('arrow', TRIGGER_COLOR) + marker('arrow-clone', CLONE_COLOR);
  svg.append(defs);
  for (const e of layout.edges) {
    // An S curve that ends in a short straight piece, so the head lies along a horizontal line.
    const straight = 12;
    const bendEnd = e.x2 - straight;
    const mid = (e.x1 + bendEnd) / 2;
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', `M${e.x1},${e.y1} C${mid},${e.y1} ${mid},${e.y2} ${bendEnd},${e.y2} L${e.x2 - 1},${e.y2}`);
    // A git clone arrow is violet and solid: dashed lines belong to stubs.
    path.setAttribute('stroke', e.clone ? CLONE_COLOR : TRIGGER_COLOR);
    path.setAttribute('stroke-width', '2');
    path.setAttribute('fill', 'none');
    path.setAttribute('marker-end', e.clone ? 'url(#arrow-clone)' : 'url(#arrow)');
    if (e.clone) path.setAttribute('class', 'clone-edge');
    if (e.dashed) path.setAttribute('stroke-dasharray', '4 3');
    svg.append(path);
  }
  inner.append(svg);
  // The label sits on the start of each clone arrow.
  for (const e of layout.edges) {
    if (e.clone) inner.append(el('span', { class: 'clone-label', style: { left: `${e.x1 + 6}px`, top: `${e.y1 - 16}px` } }, 'git clone'));
  }

  for (const b of layout.boxes) {
    const isPipeline = b.node.kind === 'pipeline';
    inner.append(el('div', {
      class: isPipeline ? `node${b.node.viaClone ? ' clone-target' : ''}` : 'node stub',
      title: isPipeline ? null : stubTitle(b.node),
      style: { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` },
    }, isPipeline ? renderPipelineNode(b.node, watchId) : renderStubNode(b.node)));
  }
  return el('div', { class: 'graph' }, inner);
}

// ---------- lanes ----------

async function removeWatch(watch) {
  const question = watch.group
    ? `Hide ${watch.project} from group ${watch.group.path}?`
    : `Remove ${watch.project} / ${refLabel(watch)}?`;
  if (!confirm(question)) return;
  await fetch(`/api/watches/${encodeURIComponent(watch.id)}`, { method: 'DELETE' });
  setCollapsed(watch.id, false);
  refresh(true);
}

async function removeGroup(group) {
  if (!confirm(`Remove group ${group.path} and all its lanes?`)) return;
  await fetch(`/api/watches/${encodeURIComponent(group.id)}`, { method: 'DELETE' });
  refresh(true);
}

// A subgroup is hidden like a project: its full path goes to the group's "excluded" list.
async function removeSubgroup(group, sub) {
  if (!confirm(`Hide subgroup ${group.path}/${sub} and all its projects?`)) return;
  await fetch(`/api/watches/${encodeURIComponent(`${group.id}:${group.path}/${sub}`)}`, { method: 'DELETE' });
  refresh(true);
}

async function showHidden(group, path) {
  await fetch(`/api/watches/${encodeURIComponent(`${group.id}:${path}`)}/show`, { method: 'POST' });
  refresh(true);
}

// Open lists of hidden projects, subgroups and branches. A view setting kept in localStorage,
// so a reload keeps the list open. key: a group id, or `branches:<id>` of an active-branches project.
const hiddenListKey = (key) => `hiddenOpen:${key}`;
const isListOpen = (key) => localStorage.getItem(hiddenListKey(key)) === '1';
function toggleHiddenList(key) {
  if (isListOpen(key)) localStorage.removeItem(hiddenListKey(key));
  else localStorage.setItem(hiddenListKey(key), '1');
  render(lastEntries);
}

const daysLabel = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;

// Hides or shows one branch of an active-branches project by changing the project's ref.
async function setBranchHidden(set, branch, hide) {
  const excluded = new Set(set.ref.excluded ?? []);
  if (hide) excluded.add(branch);
  else excluded.delete(branch);
  const ref = { type: 'active-branches', days: set.ref.days, ...(excluded.size ? { excluded: [...excluded] } : {}) };
  await fetch(`/api/watches/${encodeURIComponent(set.id)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ref }),
  });
  refresh(true);
}

// Header of an active-branches project: name, ref picker, window, status of its branches.
// Returns the header and, when open, the list of hidden branches.
function renderBranchHead(set, members, hidden, duplicates) {
  const base = { id: set.id, project: set.project, ref: set.ref, group: set.group };
  const excluded = set.ref.excluded ?? [];
  const listKey = `branches:${set.id}`;
  const listOpen = excluded.length > 0 && isListOpen(listKey);
  const toggleList = () => toggleHiddenList(listKey);
  const head = el('div', { class: 'subgroup-head branches-head' },
    el('span', { class: 'subgroup-name', title: set.project }, projectLink(set.project, set.group ? set.project.split('/').pop() : set.project)),
    el('button', {
      type: 'button', class: 'ref-picker', title: 'Choose a branch or tag',
      onclick: (ev) => openRefPicker(base, ev.currentTarget),
    }, 'all active branches ▾'),
    el('span', { class: 'muted' }, [
      `last ${daysLabel(set.ref.days)}`,
      `${members.length} ${members.length === 1 ? 'branch' : 'branches'}`,
      hidden ? `${hidden} shown in another lane` : null,
    ].filter(Boolean).join(' · ')),
    memberStatus(members, duplicates),
    set.error ? el('span', { class: 'lane-error' }, set.error) : null,
    el('span', { class: 'actions' },
      excluded.length ? el('button', { type: 'button', onclick: toggleList }, `${excluded.length} hidden ${listOpen ? '▴' : '▾'}`) : null,
      lanesButton(members),
      foldButton(set.id, 'branches'),
      el('button', {
        type: 'button',
        title: set.group ? 'Hide this project; the group header lists it under hidden' : 'Remove this project',
        onclick: () => removeWatch(base),
      }, set.group ? 'hide' : 'remove')));
  const parts = [head];
  if (listOpen) {
    parts.push(el('div', { class: 'hidden-list' },
      ...excluded.map((branch) => el('div', { class: 'hidden-item' },
        el('span', {}, branch),
        el('button', { type: 'button', onclick: () => setBranchHidden(set, branch, false) }, 'show')))));
  }
  if (!members.length && !set.error) {
    parts.push(el('div', { class: 'muted branch-empty' }, `No branch had a pipeline in the last ${daysLabel(set.ref.days)}`));
  }
  return parts;
}

// Subheader of a subgroup inside a watched group. "collapse" folds every lane of the subgroup.
// A folded group or subgroup shows only its header; the lanes under it are not drawn.
// The fold state is a view setting and lives in localStorage, like folded lanes.
const foldKey = (groupId, sub = '') => `folded:${groupId}:${sub}`;
const isFolded = (groupId, sub) => localStorage.getItem(foldKey(groupId, sub)) === '1';
function toggleFold(groupId, sub) {
  if (isFolded(groupId, sub)) localStorage.removeItem(foldKey(groupId, sub));
  else localStorage.setItem(foldKey(groupId, sub), '1');
  render(lastEntries);
}

// Status of the members in one line, so a problem stays visible in a folded header.
function memberStatus(members, duplicates) {
  if (!members.length) return null;
  const parts = memberStatusParts(countMemberStatus(members, duplicates))
    .map(({ status, text }) => el('span', { class: statusClass(status) }, `${icon(status)} ${text}`));
  return parts.length ? el('span', { class: 'member-status' }, ...parts) : null;
}

// Folds the graphs of the given lanes into one-line rows, or opens them again.
// The group, subgroup or project around them stays open.
function lanesButton(members) {
  const ids = members.filter((m) => m.chain).map((m) => m.watch.id);
  if (!ids.length) return null;
  const anyOpen = ids.some((id) => !isCollapsed(id));
  return el('button', {
    type: 'button', title: anyOpen ? 'Collapse the lanes to one line each' : 'Expand the lanes',
    onclick: () => { ids.forEach((id) => setCollapsed(id, anyOpen)); render(lastEntries); },
  }, anyOpen ? 'lanes ▴' : 'lanes ▾');
}

function foldButton(groupId, sub) {
  const folded = isFolded(groupId, sub);
  return el('button', {
    type: 'button', title: folded ? 'Show the lanes' : 'Hide the lanes',
    onclick: () => toggleFold(groupId, sub),
  }, folded ? 'expand' : 'collapse');
}

function renderSubgroupHead(group, sub, members, hidden, duplicates) {
  return el('div', { class: 'subgroup-head' },
    el('span', { class: 'subgroup-name', title: `${group.path}/${sub}` }, sub.split('/').pop()),
    el('span', { class: 'muted' }, [
      `${members.length} projects`,
      hidden ? `${hidden} shown in another lane` : null,
    ].filter(Boolean).join(' · ')),
    memberStatus(members, duplicates),
    el('span', { class: 'actions' },
      lanesButton(members),
      foldButton(group.id, sub),
      el('button', { type: 'button', title: 'Hide this subgroup; the group header lists it under hidden', onclick: () => removeSubgroup(group, sub) }, 'hide')));
}

// Returns the group header and, when it is open, the list of hidden projects and subgroups.
function renderGroupHead(group, hidden, members = [], duplicates = new Map()) {
  const excluded = group.excluded ?? [];
  const listOpen = excluded.length > 0 && isListOpen(group.id);
  const toggleList = () => toggleHiddenList(group.id);
  const head = el('div', { class: 'group-head' },
    el('span', { class: 'group-name' }, `group ${group.path}`),
    el('span', { class: 'muted' }, [
      `${group.count} projects`,
      hidden ? `${hidden} with a chain shown in another lane` : null,
    ].filter(Boolean).join(' · ')),
    memberStatus(members, duplicates),
    group.error ? el('span', { class: 'lane-error' }, group.error) : null,
    el('span', { class: 'actions' },
      excluded.length ? el('button', { type: 'button', onclick: toggleList }, `${excluded.length} hidden ${listOpen ? '▴' : '▾'}`) : null,
      lanesButton(members),
      foldButton(group.id),
      el('button', { type: 'button', onclick: () => removeGroup(group) }, 'remove group')));
  if (!listOpen) return [head];
  const list = el('div', { class: 'hidden-list' },
    ...excluded.map((path) => el('div', { class: 'hidden-item' },
      el('span', {}, path.startsWith(`${group.path}/`) ? path.slice(group.path.length + 1) : path),
      el('button', { type: 'button', onclick: () => showHidden(group, path) }, 'show'))));
  return [head, list];
}

// The GitLab URL from the last /api/chains answer: project names link to their project pages.
let gitlabUrl = null;

// A project name that opens the project in GitLab. Before the first answer it is plain text.
const projectLink = (project, text) => (gitlabUrl
  ? el('a', { class: 'repo-link', href: `${gitlabUrl}/${project}`, target: '_blank', rel: 'noopener', title: project }, text)
  : text);

function renderLane(entry, alsoShown = []) {
  const { watch, chain, error, viaTriggerToken, stale } = entry;
  const collapsed = isCollapsed(watch.id);
  const top = chain ? firstPipeline(chain) : null;
  const summary = chain ? summarizeChain(chain) : null;

  const status = top ? pipelineStatus(top) : (error ? 'failed' : 'unknown');
  const sumText = summary
    ? [
      top && watch.ref.type === 'latest-tag' ? top.ref : null,
      `${summary.pipelines} pipelines`,
      summary.failed ? `${summary.failed} failed` : null,
      top ? timeAgo(top.createdAt) : null,
    ].filter(Boolean).join(' · ')
    : '';

  // A branch lane of an active-branches project sits under the project header, so it shows the branch only.
  const nameEl = watch.parent
    ? el('span', { class: `name ${statusClass(status)}`, title: `${watch.project} / ${watch.ref.name}` }, `${icon(status)} ${watch.ref.name}`)
    : [
      // Inside a group the headers already show the path, so a member lane shows only the project name.
      el('span', { class: `name ${statusClass(status)}`, title: watch.project },
        `${icon(status)} `, projectLink(watch.project, watch.group ? watch.project.split('/').pop() : watch.project), ' /'),
      el('button', {
        type: 'button', class: `ref-picker ${statusClass(status)}`, title: 'Choose a branch or tag',
        onclick: (ev) => openRefPicker(watch, ev.currentTarget),
      }, `${refLabel(watch)} ▾`),
    ];
  const head = el('div', { class: 'lane-head' },
    nameEl,
    el('span', { class: 'muted' }, sumText),
    viaTriggerToken ? el('span', { class: 'badge' }, 'started by trigger token') : null,
    stale ? el('span', { class: 'badge' }, 'old data') : null,
    alsoShown?.length ? el('span', { class: 'muted also' }, `also covers ${alsoShown.join(', ')}`) : null,
    el('span', { class: 'actions' },
      chain ? el('button', {
        type: 'button',
        onclick: () => { setCollapsed(watch.id, !collapsed); render(lastEntries); },
      }, collapsed ? 'expand' : 'collapse') : null,
      watch.parent
        ? el('button', { type: 'button', title: 'Hide this branch; the project header lists it under hidden', onclick: () => setBranchHidden(watch.parent, watch.ref.name, true) }, 'hide')
        : el('button', {
          type: 'button',
          title: watch.group ? 'Hide this project; the group header lists it under hidden' : 'Remove this lane',
          onclick: () => removeWatch(watch),
        }, watch.group ? 'hide' : 'remove')));

  let body;
  if (error) body = el('div', { class: 'lane-error' }, error);
  else if (!chain) body = el('div', { class: 'muted' }, 'No pipelines on this branch or tag yet');
  else if (collapsed) body = el('div', { class: 'lane-line' }, summary.line);
  else body = renderGraph(chain, watch.id);

  return el('section', { class: 'lane', 'data-watch': watch.id }, head, body);
}

let lastEntries = [];
let lastGroups = [];

const laneName = (watch) => `${watch.project.split('/').pop()} / ${refLabel(watch)}`;

// Lanes in watches.json order. Members of a group follow their group header.
// A lane whose chain is already shown by another lane is hidden; the kept lane lists it.
// Text in the search box. While it is not empty, only matching lanes are drawn and folds are ignored.
let searchQuery = '';

let lastBranchSets = [];

// An active-branches project with no lane (no active branch, or an error) still needs its header,
// so it enters the lists as a placeholder entry without a lane of its own.
function placeholdersFor(branchSets, entries) {
  return branchSets
    .filter((b) => !entries.some((e) => e.watch.parent?.id === b.id))
    .map((b) => ({ placeholder: true, watch: { id: `${b.id} `, project: b.project, ref: b.ref, group: b.group, parent: b } }));
}

// Turns a list of entries into items: a lane, or a block of branch lanes under one project header.
// A block takes the place of its first member.
function blockify(list) {
  const items = [];
  const blocks = new Map();
  for (const e of list) {
    const parentId = e.watch.parent?.id;
    if (!parentId) {
      items.push({ entry: e });
      continue;
    }
    if (!blocks.has(parentId)) {
      const block = { set: e.watch.parent, members: [] };
      blocks.set(parentId, block);
      items.push(block);
    }
    if (!e.placeholder) blocks.get(parentId).members.push(e);
  }
  return items;
}

function render(allEntries, groups = lastGroups, branchSets = lastBranchSets) {
  lastEntries = allEntries;
  lastGroups = groups;
  lastBranchSets = branchSets;
  const entries = searchQuery ? allEntries.filter((e) => matchesSearch(e, searchQuery)) : allEntries;
  const searchCount = $('search-count');
  searchCount.hidden = !searchQuery;
  searchCount.textContent = `${entries.length} of ${allEntries.length}`;
  const folded = (groupId, sub) => !searchQuery && isFolded(groupId, sub);
  const duplicates = findDuplicates(entries);
  const covered = new Map();
  for (const e of entries) {
    const keptId = duplicates.get(e.watch.id);
    if (keptId) covered.set(keptId, [...(covered.get(keptId) ?? []), laneName(e.watch)]);
  }
  const hiddenInGroup = (groupId) => entries.filter((e) => e.watch.group?.id === groupId && duplicates.has(e.watch.id)).length;
  const withPlaceholders = searchQuery ? entries : [...entries, ...placeholdersFor(branchSets, entries)];

  const mode = sortMode();
  const itemKey = (i) => {
    if (i.entry) return entrySortKey(i.entry);
    if (i.set) return groupSortKey(i.set.project.split('/').pop(), i.members);
    return groupSortKey(groups.find((g) => g.id === i.groupId)?.path ?? '', i.members);
  };
  const sortItems = (list) => (mode === 'added' ? list : list.sort((a, b) => compareSortKeys(mode, itemKey(a), itemKey(b))));

  // Draws lanes and active-branches blocks into `into`.
  const drawItems = (items, into) => {
    for (const item of items) {
      if (item.entry) {
        if (!duplicates.has(item.entry.watch.id)) into.push(renderLane(item.entry, covered.get(item.entry.watch.id)));
        continue;
      }
      const sorted = mode === 'added' ? item.members : sortItems(item.members.map((entry) => ({ entry }))).map((i) => i.entry);
      // The default branch stays on top in every sort mode.
      const isDefault = (m) => m.watch.ref.name === item.set.defaultBranch;
      const members = [...sorted.filter(isDefault), ...sorted.filter((m) => !isDefault(m))];
      const box = [...renderBranchHead(item.set, members, members.filter((x) => duplicates.has(x.watch.id)).length, duplicates)];
      if (!folded(item.set.id, 'branches')) {
        for (const m of members) if (!duplicates.has(m.watch.id)) box.push(renderLane(m, covered.get(m.watch.id)));
      }
      into.push(el('div', { class: 'branch-block' }, ...box));
    }
  };

  // Top level: standalone lanes, active-branches blocks and groups, in watches.json order or sorted.
  const items = [];
  const topLevel = withPlaceholders.filter((e) => !e.watch.group);
  for (const item of blockify(topLevel)) items.push(item);
  for (const e of withPlaceholders) {
    const groupId = e.watch.group?.id;
    if (groupId && !items.some((i) => i.groupId === groupId)) {
      items.push({ groupId, members: withPlaceholders.filter((x) => x.watch.group?.id === groupId) });
    }
  }
  if (!searchQuery) for (const g of groups) if (!items.some((i) => i.groupId === g.id)) items.push({ groupId: g.id, members: [] });
  // Keep watches.json order between lanes and groups: items were collected lanes first, so restore it.
  const firstIndex = (i) => withPlaceholders.indexOf(i.entry ?? i.members[0] ?? withPlaceholders.find((e) => e.watch.parent?.id === i.set?.id));
  if (mode === 'added') items.sort((a, b) => (firstIndex(a) < 0 ? 1e9 : firstIndex(a)) - (firstIndex(b) < 0 ? 1e9 : firstIndex(b)));
  else sortItems(items);

  const out = [];
  for (const item of items) {
    if (!item.groupId) {
      drawItems([item], out);
      continue;
    }
    const { groupId } = item;
    const groupMembers = item.members;
    const realMembers = groupMembers.filter((m) => !m.placeholder);
    const group = groups.find((g) => g.id === groupId) ?? groupMembers[0]?.watch.group;
    if (!group) continue;
    // A group is one framed block: its header, then its tree of subgroups and lanes.
    const block = [...renderGroupHead(group, hiddenInGroup(groupId), realMembers, duplicates)];
    out.push(el('div', { class: `group-block${folded(groupId) ? ' folded' : ''}` }, ...block));
    if (folded(groupId) || !groupMembers.length) continue;
    // The group as a tree: its own projects first, then each subgroup in a box indented one level.
    // A folded subgroup keeps its header and hides everything under it.
    const drawNode = (node, into) => {
      drawItems(blockify(node.entries), into);
      for (const child of node.children) {
        const members = treeEntries(child).filter((m) => !m.placeholder);
        // A subgroup is a framed block too: its header, then its own lanes and subgroups.
        const box = [renderSubgroupHead(group, child.path, members, members.filter((x) => duplicates.has(x.watch.id)).length, duplicates)];
        const subFolded = folded(groupId, child.path);
        if (!subFolded) {
          const body = [];
          drawNode(child, body);
          box.push(el('div', { class: 'subgroup-body' }, ...body));
        }
        into.push(el('div', { class: `subgroup${subFolded ? ' folded' : ''}` }, ...box));
      }
    };
    const body = [];
    drawNode(sortTree(buildGroupTree(groupMembers, group.path), mode), body);
    out.at(-1).append(el('div', { class: 'group-body' }, ...body));
  }

  const lanes = $('lanes');
  lanes.replaceChildren(...out);
  if (!out.length) {
    lanes.append(el('p', { class: 'muted' }, searchQuery
      ? `No lanes match "${searchQuery}". Esc clears the search.`
      : 'Nothing watched yet. Click "+ add" and paste a pipeline, project or group link.'));
  }
  updateLanesToggle();
  applyBusy();
}

// The header button works on the lanes drawn right now, so during a search only on the found ones.
function updateLanesToggle() {
  const ids = [...document.querySelectorAll('.lane[data-watch]')]
    .filter((l) => l.querySelector('.graph, .lane-line'))
    .map((l) => l.dataset.watch);
  const button = $('lanes-toggle');
  const anyOpen = ids.some((id) => !isCollapsed(id));
  button.hidden = !ids.length;
  button.textContent = anyOpen ? 'collapse lanes' : 'expand lanes';
  button.onclick = () => { ids.forEach((id) => setCollapsed(id, anyOpen)); render(lastEntries); };
}

function showRateLimit(until) {
  const notice = $('rate-limit');
  if (until) {
    const sec = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    notice.textContent = `GitLab rate limit: next request in ${sec} s`;
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }
}

// The request count shows how many GitLab API calls the last refresh cost.
// The tooltip has the time of each stage of a full refresh, to find a slow one.
const stamp = (stats) => {
  const count = stats ? ` · ${stats.gitlabRequests} requests` : '';
  const updated = $('updated');
  updated.textContent = `updated ${new Date().toLocaleTimeString('en-GB')}${count}`;
  if (stats?.ms) updated.title = Object.entries(stats.ms).map(([stage, ms]) => `${stage} ${ms} ms`).join(' · ');
};

// Rebuilds one chain on the server, past its cache, and redraws only that lane.
async function refreshLane(watchId) {
  let res;
  let body;
  try {
    res = await showBusy(watchId, () => fetch(`/api/chains/${encodeURIComponent(watchId)}/refresh`, { method: 'POST' }));
    if (res.status === 401 || res.status === 404) return refresh();
    body = await res.json();
  } catch {
    $('offline').hidden = false;
    return;
  }
  $('offline').hidden = true;
  try {
    if (!res.ok) {
      const banner = $('auth-banner');
      banner.textContent = body.error ?? `Server error ${res.status}`;
      banner.hidden = false;
      return;
    }
    render(lastEntries.map((e) => (e.watch.id === watchId ? body.entry : e)));
    showRateLimit(body.rateLimitedUntil);
    stamp(body.stats);
  } catch (e) {
    showPageError(e);
  }
}

let inFlight = null;

// One full refresh at a time. Its refresh buttons stay disabled until it ends (see applyBusy).
// A fresh request that arrives during another refresh runs right after it.
async function refresh(fresh = false) {
  while (inFlight) {
    if (!fresh) return inFlight;
    await inFlight;
  }
  // After a startup snapshot the page asks again at once and waits for the running refresh.
  inFlight = load(fresh)
    .then((fromSnapshot) => (fromSnapshot ? load(false, true) : undefined))
    .finally(() => { inFlight = null; });
  return inFlight;
}

let lastRefreshAt = 0;

// Returns true when the answer is the startup snapshot of the server.
async function load(fresh, wait = false) {
  lastRefreshAt = Date.now();
  let res;
  let body;
  try {
    res = await showBusy(null, () => fetch(fresh ? '/api/chains?fresh=1' : wait ? '/api/chains?wait=1' : '/api/chains'));
    body = await res.json();
  } catch {
    $('offline').hidden = false;
    return;
  }
  $('offline').hidden = true;
  const banner = $('auth-banner');
  try {
    if (res.status === 401) {
      banner.textContent = body.error;
      banner.hidden = false;
      $('lanes').replaceChildren();
    } else if (!res.ok) {
      banner.textContent = body.error ?? `Server error ${res.status}`;
      banner.hidden = false;
      $('lanes').replaceChildren();
    } else {
      banner.hidden = true;
      gitlabUrl = body.gitlabUrl ?? null;
      render(body.entries, body.groups ?? [], body.branchSets ?? []);
      showRateLimit(body.rateLimitedUntil);
    }
    if (res.ok && body.snapshotAt) stampSnapshot(body.snapshotAt);
    else stamp(body.stats);
    // An error answer has no stage times: the tooltip of the snapshot or of an old refresh goes.
    if (!res.ok) $('updated').title = '';
    return Boolean(res.ok && body.snapshotAt);
  } catch (e) {
    showPageError(e);
  }
}

// The data of the last server run, shown while the first refresh after a start runs:
// the header gives its time in place of the time of a refresh.
function stampSnapshot(at) {
  const time = new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const updated = $('updated');
  updated.textContent = `data from ${time} · updating…`;
  updated.title = 'Data of the last server run. The first refresh after the server start is running.';
}

// A bug in the page is not a lost connection: it shows its message and goes to the console.
function showPageError(e) {
  console.error(e);
  const banner = $('auth-banner');
  banner.textContent = `The page failed to draw the data: ${e?.message ?? e}`;
  banner.hidden = false;
}

// ---------- branch and tag picker ----------

// The menu lives in <body>, so a lane re-render during auto refresh does not close it.
let openMenu = null;

function closeRefPicker() {
  openMenu?.remove();
  openMenu = null;
}

document.addEventListener('click', (ev) => {
  if (openMenu && !openMenu.contains(ev.target) && !ev.target.closest('.ref-picker')) closeRefPicker();
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeRefPicker(); });

const sameRef = (a, b) => a.type === b.type && (a.name ?? null) === (b.name ?? null) && (a.days ?? null) === (b.days ?? null);

async function chooseRef(watch, ref) {
  closeRefPicker();
  try {
    const res = await fetch(`/api/watches/${encodeURIComponent(watch.id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ref }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch {
    $('offline').hidden = false;
    return;
  }
  // Switching to or from "all active branches" changes the set of lanes, so all lanes reload.
  if (ref.type === 'active-branches' || watch.ref.type === 'active-branches') {
    refresh(true);
    return;
  }
  render(lastEntries.map((e) => (e.watch.id === watch.id
    ? { ...e, watch: { ...e.watch, ref } }
    : e)));
  refreshLane(watch.id);
}

function openRefPicker(watch, anchor) {
  if (openMenu?.dataset.watch === watch.id) return closeRefPicker();
  closeRefPicker();
  const rect = anchor.getBoundingClientRect();
  const input = el('input', { type: 'search', placeholder: 'Filter branches and tags' });
  const list = el('div', { class: 'ref-list' }, el('div', { class: 'ref-note' }, 'loading…'));
  const menu = el('div', {
    class: 'ref-menu', 'data-watch': watch.id,
    style: { top: `${rect.bottom + window.scrollY + 4}px`, left: `${rect.left + window.scrollX}px` },
  }, input, list);
  document.body.append(menu);
  openMenu = menu;

  const item = (label, ref) => el('button', {
    type: 'button', class: `ref-item${sameRef(ref, watch.ref) ? ' current' : ''}`,
    onclick: () => chooseRef(watch, ref),
  }, label);
  const group = (title, names, type) => [
    el('div', { class: 'ref-group' }, title),
    ...(names.length ? names.map((n) => item(n, { type, name: n })) : [el('div', { class: 'ref-note' }, 'none found')]),
  ];

  // The modes depend on the whole project, so the first load without a search decides them:
  // "latest tag" needs a tag, "all active branches" a branch other than the default one.
  // The mode the lane uses now always stays in the list.
  let modes = null;
  let seq = 0;
  const load = async () => {
    const mine = ++seq;
    const search = input.value.trim();
    try {
      const res = await fetch(`/api/watches/${encodeURIComponent(watch.id)}/refs?search=${encodeURIComponent(search)}`);
      const data = await res.json();
      if (mine !== seq || openMenu !== menu) return;
      if (!res.ok) {
        list.replaceChildren(el('div', { class: 'ref-note form-error' }, data.error));
        return;
      }
      if (!search) {
        modes = {
          tag: data.tags.length > 0,
          branches: data.branches.some((b) => b !== data.defaultBranch),
        };
      }
      const showTag = modes?.tag !== false || watch.ref.type === 'latest-tag';
      const showBranches = modes?.branches !== false || watch.ref.type === 'active-branches';
      list.replaceChildren(...[
        showTag ? item('latest tag', { type: 'latest-tag' }) : null,
        showBranches ? item('all active branches · 1 day', { type: 'active-branches', days: 1 }) : null,
        showBranches ? item('all active branches · 3 days', { type: 'active-branches', days: 3 }) : null,
        // The default branch first, then the rest in GitLab's order.
        ...group('Branches', [...data.branches.filter((b) => b === data.defaultBranch), ...data.branches.filter((b) => b !== data.defaultBranch)], 'branch'),
        ...group('Tags', data.tags, 'tag'),
      ].filter(Boolean));
    } catch {
      if (mine === seq) list.replaceChildren(el('div', { class: 'ref-note form-error' }, 'No connection to the server'));
    }
  };
  let timer = null;
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 250); });
  load();
  input.focus();
}

// ---------- add form ----------

function setupForm() {
  const form = $('add-form');
  const errorBox = $('add-error');
  const close = () => { form.hidden = true; form.reset(); errorBox.hidden = true; };

  $('add-open').addEventListener('click', () => { form.hidden = false; $('add-url').focus(); });
  $('add-cancel').addEventListener('click', close);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const body = { url: $('add-url').value };
    try {
      const res = await fetch('/api/watches', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await res.json();
      if (!res.ok) {
        errorBox.textContent = result.error;
        errorBox.hidden = false;
        return;
      }
      if (!result.added.length) {
        errorBox.textContent = `Nothing added. Already watched or without a default branch: ${result.skipped.join(', ')}`;
        errorBox.hidden = false;
        return;
      }
      close();
      refresh();
    } catch {
      errorBox.textContent = 'No connection to the server';
      errorBox.hidden = false;
    }
  });
}

// ---------- auto refresh ----------

let timer = null;

// The search text is kept in sessionStorage: a reload in the same tab shows the same filtered
// lanes, and a new tab or a later visit starts without a filter that hides lanes.
function setupSearch() {
  const input = $('search');
  const apply = (value) => {
    searchQuery = value.trim();
    if (value) sessionStorage.setItem('search', value);
    else sessionStorage.removeItem('search');
    render(lastEntries);
  };
  input.value = sessionStorage.getItem('search') ?? '';
  searchQuery = input.value.trim();
  input.addEventListener('input', () => apply(input.value));
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      input.value = '';
      apply('');
    }
  });
}

function setupSort() {
  const select = $('sort');
  select.value = sortMode();
  select.addEventListener('change', () => {
    localStorage.setItem('sortMode', select.value);
    render(lastEntries);
  });
}

function setupAutoRefresh() {
  const select = $('interval');
  const saved = localStorage.getItem('refreshSec');
  select.value = saved ?? String(DEFAULT_INTERVAL_SEC);
  if (select.selectedIndex < 0) select.value = String(DEFAULT_INTERVAL_SEC);
  // A hidden tab does not poll GitLab. A refresh that already runs finishes.
  const schedule = () => {
    clearInterval(timer);
    const sec = Number(select.value);
    timer = sec > 0 ? setInterval(() => { if (document.visibilityState !== 'hidden') refresh(); }, sec * 1000) : null;
  };
  // Back in the tab: refresh at once if the last refresh is older than one interval.
  document.addEventListener('visibilitychange', () => {
    const sec = Number(select.value);
    if (document.visibilityState === 'visible' && sec > 0 && Date.now() - lastRefreshAt > sec * 1000) refresh();
  });
  select.addEventListener('change', () => {
    localStorage.setItem('refreshSec', select.value);
    schedule();
  });
  $('refresh-all').addEventListener('click', () => refresh(true));
  schedule();
}

setupForm();
setupSearch();
setupSort();
setupAutoRefresh();
refresh();
