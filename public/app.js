import { layoutChain, summarizeChain, pipelineNumber } from './layout.js';

const DEFAULT_INTERVAL_SEC = 30;
const SVG_NS = 'http://www.w3.org/2000/svg';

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
  return watch.ref.type === 'latest-tag' ? 'latest tag' : watch.ref.name;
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

function renderPipelineNode(node, watchId) {
  const head = el('div', { class: 'node-head' },
    refreshButton(watchId, 'node-refresh', ''),
    el('a', { class: 'repo', href: node.webUrl, target: '_blank', rel: 'noopener' },
      iconEl(node.status), ` ${node.project}`),
    el('span', { class: 'meta' },
      `#${pipelineNumber(node)} · ${node.ref} · ${String(node.sha).slice(0, 8)} · ${timeAgo(node.createdAt)}`));
  const body = node.stages.flatMap((stage) => [
    el('div', { class: 'stage' }, stage.name),
    ...stage.jobs.map((job) => el(job.webUrl ? 'a' : 'span', {
      class: `job${job.isTrigger ? ' trigger' : ''}`,
      href: job.webUrl, target: '_blank', rel: 'noopener', title: `${job.name}: ${job.status}`,
    }, iconEl(job.status), ` ${job.name}${job.isTrigger ? ' ⇢' : ''}`)),
  ]);
  return [head, ...body];
}

const STUB_TEXT = {
  'not-created': (n) => `not started (${n.status})`,
  'no-access': () => 'the token cannot see this project',
  'upstream-hidden': () => 'linked, but hidden from the token',
  'depth-limit': () => 'chain is deeper than 10 levels',
};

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
  defs.innerHTML = '<marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">'
    + '<path d="M0,0 L8,4 L0,8 z" fill="#0969da"/></marker>';
  svg.append(defs);
  for (const e of layout.edges) {
    const mid = (e.x1 + e.x2) / 2;
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', `M${e.x1},${e.y1} C${mid},${e.y1} ${mid},${e.y2} ${e.x2 - 2},${e.y2}`);
    path.setAttribute('stroke', '#0969da');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('fill', 'none');
    path.setAttribute('marker-end', 'url(#arrow)');
    if (e.dashed) path.setAttribute('stroke-dasharray', '4 3');
    svg.append(path);
  }
  inner.append(svg);

  for (const b of layout.boxes) {
    const isPipeline = b.node.kind === 'pipeline';
    inner.append(el('div', {
      class: isPipeline ? 'node' : 'node stub',
      style: { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` },
    }, isPipeline ? renderPipelineNode(b.node, watchId) : renderStubNode(b.node)));
  }
  return el('div', { class: 'graph' }, inner);
}

// ---------- lanes ----------

async function removeWatch(watch) {
  if (!confirm(`Remove ${watch.project} / ${refLabel(watch)}?`)) return;
  await fetch(`/api/watches/${encodeURIComponent(watch.id)}`, { method: 'DELETE' });
  setCollapsed(watch.id, false);
  refresh();
}

function renderLane(entry) {
  const { watch, chain, error, viaTriggerToken, stale } = entry;
  const collapsed = isCollapsed(watch.id);
  const top = chain ? firstPipeline(chain) : null;
  const summary = chain ? summarizeChain(chain) : null;

  const status = top?.status ?? (error ? 'failed' : 'unknown');
  const sumText = summary
    ? [
      top && watch.ref.type === 'latest-tag' ? top.ref : null,
      `${summary.pipelines} pipelines`,
      summary.failed ? `${summary.failed} failed` : null,
      top ? timeAgo(top.createdAt) : null,
    ].filter(Boolean).join(' · ')
    : '';

  const head = el('div', { class: 'lane-head' },
    el('span', { class: `name ${statusClass(status)}` }, `${icon(status)} ${watch.project} /`),
    el('button', {
      type: 'button', class: `ref-picker ${statusClass(status)}`, title: 'Choose a branch or tag',
      onclick: (ev) => openRefPicker(watch, ev.currentTarget),
    }, `${refLabel(watch)} ▾`),
    el('span', { class: 'muted' }, sumText),
    viaTriggerToken ? el('span', { class: 'badge' }, 'started by trigger token') : null,
    stale ? el('span', { class: 'badge' }, 'old data') : null,
    el('span', { class: 'actions' },
      refreshButton(watch.id, '', ' refresh'),
      chain ? el('button', {
        type: 'button',
        onclick: () => { setCollapsed(watch.id, !collapsed); render(lastEntries); },
      }, collapsed ? 'expand' : 'collapse') : null,
      el('button', { type: 'button', onclick: () => removeWatch(watch) }, 'remove')));

  let body;
  if (error) body = el('div', { class: 'lane-error' }, error);
  else if (collapsed) body = el('div', { class: 'lane-line' }, summary.line);
  else body = renderGraph(chain, watch.id);

  return el('section', { class: 'lane', 'data-watch': watch.id }, head, body);
}

let lastEntries = [];

function render(entries) {
  lastEntries = entries;
  const lanes = $('lanes');
  lanes.replaceChildren(...entries.map(renderLane));
  if (!entries.length) {
    lanes.append(el('p', { class: 'muted' }, 'Nothing watched yet. Click "+ add" and paste a pipeline link.'));
  }
  applyBusy();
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

const stamp = () => { $('updated').textContent = `updated ${new Date().toLocaleTimeString('en-GB')}`; };

// Rebuilds one chain on the server, past its cache, and redraws only that lane.
async function refreshLane(watchId) {
  try {
    const res = await showBusy(watchId, () => fetch(`/api/chains/${encodeURIComponent(watchId)}/refresh`, { method: 'POST' }));
    if (res.status === 401 || res.status === 404) return refresh();
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    $('offline').hidden = true;
    render(lastEntries.map((e) => (e.watch.id === watchId ? body.entry : e)));
    showRateLimit(body.rateLimitedUntil);
    stamp();
  } catch {
    $('offline').hidden = false;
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
  inFlight = load(fresh).finally(() => { inFlight = null; });
  return inFlight;
}

async function load(fresh) {
  try {
    const res = await showBusy(null, () => fetch(fresh ? '/api/chains?fresh=1' : '/api/chains'));
    const body = await res.json();
    $('offline').hidden = true;
    const banner = $('auth-banner');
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
      render(body.entries);
      showRateLimit(body.rateLimitedUntil);
    }
    stamp();
  } catch {
    $('offline').hidden = false;
  }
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

const sameRef = (a, b) => a.type === b.type && (a.name ?? null) === (b.name ?? null);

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
      list.replaceChildren(
        item('latest tag', { type: 'latest-tag' }),
        ...group('Branches', data.branches, 'branch'),
        ...group('Tags', data.tags, 'tag'),
      );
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

function setupAutoRefresh() {
  const select = $('interval');
  const saved = localStorage.getItem('refreshSec');
  select.value = saved ?? String(DEFAULT_INTERVAL_SEC);
  if (select.selectedIndex < 0) select.value = String(DEFAULT_INTERVAL_SEC);
  const schedule = () => {
    clearInterval(timer);
    const sec = Number(select.value);
    timer = sec > 0 ? setInterval(() => refresh(), sec * 1000) : null;
  };
  select.addEventListener('change', () => {
    localStorage.setItem('refreshSec', select.value);
    schedule();
  });
  $('refresh-all').addEventListener('click', () => refresh(true));
  schedule();
}

setupForm();
setupAutoRefresh();
refresh();
