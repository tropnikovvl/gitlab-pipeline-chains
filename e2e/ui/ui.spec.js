// UI tests: the real page in headless Chrome against the real server with a fake GitLab.
// Run with `npm run test:ui`. Needs Google Chrome or Chromium (CHROME_PATH to override).
// On CI (`CI` set) a missing Chrome fails the run, else the tests skip.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, findChrome, chromeSkipReason } from './browser.js';
import { startFixtureServer, CONF_CLONED } from './fixture-server.js';
import { readSnapshot } from '../../src/snapshot.js';

const skip = chromeSkipReason({ chrome: findChrome(), ci: process.env.CI });

let browser;
let server;
let page;

before(async () => { if (!skip) browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

beforeEach(async () => {
  if (skip) return;
  server = await startFixtureServer();
  page = await browser.newPage();
  await page.goto(server.url);
  await page.eval(() => localStorage.clear());
  await page.reload();
  await settled();
});

afterEach(async () => {
  if (skip) return;
  await page.ws.close();
  await server.close();
});

// Lanes are drawn and no request is running.
function settled() {
  return page.waitFor(() => document.querySelector('.lane') && !document.getElementById('refresh-all').disabled);
}

const laneNames = () => page.eval(() => [...document.querySelectorAll('.lane .name')].map((n) => n.textContent.trim()));

function laneOf(name) {
  return `[...document.querySelectorAll('.lane')].find((l) => l.querySelector('.name').textContent.trim().includes(${JSON.stringify(name)}))`;
}

test('the group is a tree: header, indented subgroups, short names, a standalone lane', { skip }, async () => {
  const view = await page.eval(() => ({
    group: document.querySelector('.group-head .group-name').textContent,
    subgroups: [...document.querySelectorAll('.subgroup-name')].map((n) => [n.textContent, Math.round(n.getBoundingClientRect().left)]),
  }));
  assert.equal(view.group, 'group top');
  assert.deepEqual(view.subgroups.map(([n]) => n), ['e2e', 'inner', 'refs']);
  const [[, e2eLeft], [, innerLeft], [, refsLeft]] = view.subgroups;
  assert.ok(innerLeft > e2eLeft, 'inner is indented under e2e');
  assert.equal(refsLeft, e2eLeft);
  assert.deepEqual(await laneNames(), ['✓ app /', '✗ backend /', '◐ web /', '✓ gateway /', '✓ solo/app /']);
});

test('lanes with the same chain are shown once, and the kept lane says what it covers', { skip }, async () => {
  const also = await page.eval(new Function(`return ${laneOf('backend')}.querySelector('.also').textContent;`));
  assert.equal(also, 'also covers deploy / main');
  assert.ok(!(await laneNames()).some((n) => n.startsWith('✗ deploy')));
});

test('an arrow ends at the middle of the target node header', { skip }, async () => {
  const geometry = await page.eval(new Function(`
    const lane = ${laneOf('backend')};
    const d = lane.querySelector('svg path[stroke]').getAttribute('d');
    const [x, y] = d.match(/L(-?[\\d.]+),(-?[\\d.]+)$/).slice(1).map(Number);
    const inner = lane.querySelector('.graph-inner').getBoundingClientRect();
    const target = lane.querySelectorAll('.node')[1].getBoundingClientRect();
    return { x, y, left: target.left - inner.left, top: target.top - inner.top };
  `));
  assert.equal(geometry.x, geometry.left - 1);
  assert.equal(geometry.y, geometry.top + 22);
});

test('a running pipeline shows a duration that counts up', { skip }, async () => {
  const read = () => page.eval(new Function(`return ${laneOf('web')}.querySelector('.meta .duration').textContent;`));
  const first = await read();
  assert.match(first, /^1m \d+s$/);
  await page.waitFor((before) => document.querySelector('[data-since]')?.textContent !== before, { args: [first], timeout: 3000 });
});

test('search filters lanes, shows a count, and Esc clears it', { skip }, async () => {
  const search = (q) => page.eval((value) => {
    const input = document.getElementById('search');
    input.value = value;
    input.dispatchEvent(new Event('input'));
    return { count: document.getElementById('search-count').textContent, names: [...document.querySelectorAll('.lane .name')].map((n) => n.textContent.trim()) };
  }, q);
  assert.deepEqual(await search('deploy'), { count: '2 of 7', names: ['✗ backend /'] });
  assert.deepEqual((await search('running')).names, ['◐ web /']);
  assert.equal((await search('nothing-like-this')).count, '0 of 7');
  await page.eval(() => document.getElementById('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  assert.equal((await laneNames()).length, 5);
});

test('sort by name puts the standalone solo/app lane before group top', { skip }, async () => {
  const firstItem = () => page.eval(() => {
    const first = document.querySelector('#lanes').firstElementChild;
    return first.classList.contains('group-block') ? 'group' : first.querySelector('.name').textContent.trim();
  });
  assert.equal(await firstItem(), 'group');
  await page.eval(() => {
    const select = document.getElementById('sort');
    select.value = 'name';
    select.dispatchEvent(new Event('change'));
  });
  assert.equal(await firstItem(), '✓ solo/app /');
});

test('a folded subgroup hides its lanes and stays folded after a reload', { skip }, async () => {
  await page.eval(() => {
    const head = [...document.querySelectorAll('.subgroup-head')].find((h) => h.querySelector('.subgroup-name').textContent === 'e2e');
    [...head.querySelectorAll('button')].find((b) => b.textContent === 'collapse').click();
  });
  const visible = async () => (await laneNames()).map((n) => n.slice(2));
  assert.deepEqual(await visible(), ['app /', 'gateway /', 'solo/app /']);
  await page.reload();
  await settled();
  assert.deepEqual(await visible(), ['app /', 'gateway /', 'solo/app /']);
});

test('hide a project, find it in the hidden list, show it again', { skip }, async () => {
  await page.eval(new Function(`
    window.confirm = () => true;
    [...${laneOf('web')}.querySelectorAll('button')].find((b) => b.textContent === 'hide').click();
  `));
  await page.waitFor(() => [...document.querySelectorAll('.group-head button')].some((b) => b.textContent.startsWith('1 hidden')));
  assert.deepEqual((await server.readWatches())[0].excluded, ['top/e2e/inner/web']);
  await page.eval(() => [...document.querySelectorAll('.group-head button')].find((b) => b.textContent.startsWith('1 hidden')).click());
  assert.deepEqual(await page.eval(() => [...document.querySelectorAll('.hidden-item span')].map((s) => s.textContent)), ['e2e/inner/web']);
  await page.eval(() => document.querySelector('.hidden-item button').click());
  await page.waitFor(() => [...document.querySelectorAll('.lane .name')].some((n) => n.textContent.includes('web')));
  assert.deepEqual((await server.readWatches())[0].excluded, []);
});

test('the ref picker switches a lane to a tag, and latest tag picks the newest tag', { skip }, async () => {
  const pick = async (label) => {
    await page.eval(new Function(`${laneOf('solo/app')}.querySelector('.ref-picker').click();`));
    await page.waitFor(() => document.querySelector('.ref-menu .ref-group'));
    await page.eval((l) => [...document.querySelectorAll('.ref-menu .ref-item')].find((b) => b.textContent === l).click(), label);
    await page.waitFor((l) => [...document.querySelectorAll('.lane')].some((lane) => lane.querySelector('.ref-picker')?.textContent === `${l} ▾`)
      && !document.querySelector('.lane .refresh-button:disabled'), { args: [label] });
    return page.eval(new Function(`return ${laneOf('solo/app')}.querySelector('.meta').textContent;`));
  };
  const items = await page.eval(new Function(`
    ${laneOf('solo/app')}.querySelector('.ref-picker').click();
    return new Promise((resolve) => setTimeout(() => resolve([...document.querySelectorAll('.ref-menu .ref-item, .ref-menu .ref-group')].map((x) => x.textContent)), 300));
  `));
  assert.deepEqual(items, ['latest tag', 'all active branches · 1 day', 'all active branches · 3 days', 'Branches', 'main', 'develop', 'Tags', 'v2', 'v1']);
  await page.eval(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  assert.match(await pick('v1'), / · v1 · /);
  assert.deepEqual((await server.readWatches())[1].ref, { type: 'tag', name: 'v1' });
  assert.match(await pick('latest tag'), / · v2 · /);
});

test('a pipeline link added in the form becomes a new lane on its branch', { skip }, async () => {
  await page.eval(() => {
    document.getElementById('add-open').click();
    document.getElementById('add-url').value = 'https://gitlab.com/solo/app/-/pipelines/11';
    document.querySelector('#add-form button[type=submit]').click();
  });
  await page.waitFor(() => [...document.querySelectorAll('.ref-picker')].some((b) => b.textContent === 'develop ▾'));
  const added = (await server.readWatches()).at(-1);
  assert.deepEqual([added.project, added.ref], ['solo/app', { type: 'branch', name: 'develop' }]);
});

test('refresh buttons are locked while a refresh runs', { skip }, async () => {
  server.control.delayMs = 600;
  const state = await page.eval(() => {
    document.getElementById('refresh-all').click();
    return { all: document.getElementById('refresh-all').disabled, nodes: [...document.querySelectorAll('.refresh-button')].every((b) => b.disabled) };
  });
  assert.deepEqual(state, { all: true, nodes: true });
  await page.waitFor(() => document.querySelector('.lane.refreshing'));
  await settled();
  assert.equal(await page.eval(() => document.querySelectorAll('.refresh-button:disabled').length), 0);
});

test('a rejected token shows the banner', { skip }, async () => {
  server.control.authFail = true;
  await page.eval(() => document.getElementById('refresh-all').click());
  const banner = await page.waitFor(() => {
    const b = document.getElementById('auth-banner');
    return !b.hidden && b.textContent;
  });
  assert.equal(banner, 'The token is invalid or lacks the read_api scope');
});

test('all active branches: a project header with a lane per branch; a branch hides and shows again', { skip }, async () => {
  await page.eval(new Function(`${laneOf('solo/app')}.querySelector('.ref-picker').click();`));
  await page.waitFor(() => document.querySelector('.ref-menu .ref-group'));
  await page.eval(() => [...document.querySelectorAll('.ref-menu .ref-item')].find((b) => b.textContent === 'all active branches · 3 days').click());
  const block = () => page.eval(() => {
    const b = document.querySelector('.branch-block');
    if (!b) return null;
    return {
      head: b.querySelector('.branches-head .muted').textContent,
      lanes: [...b.querySelectorAll('.lane .name')].map((n) => n.textContent.trim()),
    };
  });
  await page.waitFor(() => document.querySelectorAll('.branch-block .lane').length === 2 && !document.querySelector('.refresh-button:disabled'));
  assert.deepEqual(await block(), { head: 'last 3 days · 2 branches', lanes: ['✓ main', '✓ develop'] });
  assert.deepEqual((await server.readWatches())[1].ref, { type: 'active-branches', days: 3 });

  // Sorted by name, develop would come before main; the default branch main stays on top.
  await page.eval(() => {
    const select = document.getElementById('sort');
    select.value = 'name';
    select.dispatchEvent(new Event('change'));
  });
  assert.deepEqual((await block()).lanes, ['✓ main', '✓ develop']);
  await page.eval(() => {
    const select = document.getElementById('sort');
    select.value = 'added';
    select.dispatchEvent(new Event('change'));
  });

  await page.eval(() => [...[...document.querySelectorAll('.branch-block .lane')][1].querySelectorAll('button')].find((b) => b.textContent === 'hide').click());
  await page.waitFor(() => document.querySelectorAll('.branch-block .lane').length === 1);
  assert.deepEqual((await server.readWatches())[1].ref.excluded, ['develop']);
  await page.eval(() => [...document.querySelectorAll('.branches-head button')].find((b) => b.textContent.startsWith('1 hidden')).click());
  await page.eval(() => document.querySelector('.hidden-item button').click());
  await page.waitFor(() => document.querySelectorAll('.branch-block .lane').length === 2);
});

test('collapse lanes in the header folds every lane graph but keeps groups open', { skip }, async () => {
  const state = () => page.eval(() => ({
    graphs: document.querySelectorAll('.lane .graph').length,
    lines: document.querySelectorAll('.lane .lane-line').length,
    subgroups: document.querySelectorAll('.subgroup-head').length,
    button: document.getElementById('lanes-toggle').textContent,
  }));
  assert.deepEqual(await state(), { graphs: 5, lines: 0, subgroups: 3, button: 'collapse lanes' });
  await page.eval(() => document.getElementById('lanes-toggle').click());
  assert.deepEqual(await state(), { graphs: 0, lines: 5, subgroups: 3, button: 'expand lanes' });
  await page.eval(() => document.getElementById('lanes-toggle').click());
  assert.deepEqual(await state(), { graphs: 5, lines: 0, subgroups: 3, button: 'collapse lanes' });
});

test('lanes ▴ in a subgroup header folds only the lanes of that subgroup', { skip }, async () => {
  await page.eval(() => {
    const head = [...document.querySelectorAll('.subgroup-head')].find((h) => h.querySelector('.subgroup-name').textContent === 'e2e');
    [...head.querySelectorAll('button')].find((b) => b.textContent === 'lanes ▴').click();
  });
  const collapsed = await page.eval(() => [...document.querySelectorAll('.lane')]
    .filter((l) => l.querySelector('.lane-line')).map((l) => l.querySelector('.name').textContent.trim()));
  assert.deepEqual(collapsed, ['✗ backend /', '◐ web /']);
  assert.equal(await page.eval(() => document.querySelectorAll('.subgroup-head').length), 3);
});

test('the header shows the GitLab request count of the last refresh', { skip }, async () => {
  const text = await page.eval(() => document.getElementById('updated').textContent);
  assert.match(text, /^updated \d\d:\d\d:\d\d · \d+ requests$/);
});

// Counts the /api/chains requests of the page and lets a test hide or show the tab.
async function watchChainRequests() {
  await page.eval(() => {
    window.chainCalls = 0;
    const real = window.fetch;
    window.fetch = (url, ...rest) => {
      if (String(url).startsWith('/api/chains')) window.chainCalls += 1;
      return real(url, ...rest);
    };
    window.setTabVisibility = (state) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
}

test('a hidden tab does not poll, and a refresh starts at once when it is shown again', { skip, timeout: 30_000 }, async () => {
  await watchChainRequests();
  await page.eval(() => {
    const select = document.getElementById('interval');
    select.value = '10';
    select.dispatchEvent(new Event('change'));
    window.setTabVisibility('hidden');
  });
  await new Promise((r) => setTimeout(r, 11_000));
  assert.equal(await page.eval(() => window.chainCalls), 0);
  await page.eval(() => window.setTabVisibility('visible'));
  // The next timer tick is up to 9 s away, so only the visibility handler can start this refresh in 2 s.
  await page.waitFor(() => window.chainCalls === 1, { timeout: 2000 });
});

test('a group is one framed block with its header and lanes; a standalone lane stays outside', { skip }, async () => {
  const view = await page.eval(() => {
    const blocks = [...document.querySelectorAll('#lanes > .group-block')];
    const style = blocks[0] && getComputedStyle(blocks[0]);
    return {
      blocks: blocks.length,
      head: blocks[0]?.firstElementChild.classList.contains('group-head'),
      inside: [...(blocks[0]?.querySelectorAll('.lane .name') ?? [])].map((n) => n.textContent.trim().slice(2)),
      outside: [...document.querySelectorAll('#lanes > .lane .name')].map((n) => n.textContent.trim().slice(2)),
      border: style ? parseFloat(style.borderTopWidth) : 0,
    };
  });
  assert.equal(view.blocks, 1);
  assert.equal(view.head, true);
  assert.deepEqual(view.inside, ['app /', 'backend /', 'web /', 'gateway /']);
  assert.deepEqual(view.outside, ['solo/app /']);
  assert.ok(view.border >= 1, 'the block has a frame');
});

test('each subgroup is a framed block with its header and lanes, nested in its parent', { skip }, async () => {
  const view = await page.eval(() => [...document.querySelectorAll('.subgroup')].map((b) => ({
    name: b.querySelector(':scope > .subgroup-head .subgroup-name').textContent,
    lanes: [...b.querySelectorAll(':scope > .subgroup-body > .lane .name')].map((n) => n.textContent.trim().slice(2)),
    parent: b.parentElement.closest('.subgroup')?.querySelector(':scope > .subgroup-head .subgroup-name').textContent ?? null,
    border: parseFloat(getComputedStyle(b).borderTopWidth),
  })));
  assert.deepEqual(view.map((v) => [v.name, v.lanes, v.parent]), [
    ['e2e', ['backend /'], null],
    ['inner', ['web /'], 'e2e'],
    ['refs', ['gateway /'], null],
  ]);
  assert.ok(view.every((v) => v.border >= 1), 'every subgroup has a frame');
});

test('an active-branches project without branches draws in every sort mode', { skip }, async () => {
  const other = await startFixtureServer({ watches: [{ id: 'grp', group: 'top', overrides: { 'top/refs/orders': { type: 'active-branches', days: 3 } } }] });
  try {
    for (const mode of ['added', 'newest', 'problems', 'name']) {
      await page.goto(other.url);
      await page.eval((m) => localStorage.setItem('sortMode', m), mode);
      await page.reload();
      await page.waitFor(() => document.getElementById('updated').textContent !== 'loading…');
      const view = await page.eval(() => ({
        offline: !document.getElementById('offline').hidden,
        heads: [...document.querySelectorAll('.branches-head')].map((h) => h.textContent.includes('orders')),
      }));
      assert.deepEqual(view, { offline: false, heads: [true] }, mode);
    }
  } finally {
    await other.close();
  }
});

test('a manual pipeline with a passed deploy is green and its manual job says why', { skip }, async () => {
  const other = await startFixtureServer({ watches: [{ id: 'rel', project: 'solo/release', ref: { type: 'branch', name: 'main' } }] });
  try {
    await page.goto(other.url);
    await settled();
    const view = await page.eval(() => {
      const lane = document.querySelector('.lane');
      const repo = lane.querySelector('.node .repo');
      const rollback = [...lane.querySelectorAll('.job')].find((j) => j.textContent.includes('rollback'));
      return {
        name: lane.querySelector('.name').className,
        icon: repo.querySelector('.icon').className,
        repoTitle: repo.title,
        wait: rollback.querySelector('.job-wait')?.textContent,
        jobTitle: rollback.title,
      };
    });
    assert.match(view.name, /st-success/);
    assert.match(view.icon, /st-success/);
    assert.match(view.repoTitle, /GitLab status: manual/);
    assert.equal(view.wait, 'blocks');
    assert.match(view.jobTitle, /not started: waits for a manual start and blocks the pipeline/);
  } finally {
    await other.close();
  }
});

test('an error while drawing the page shows its message, not "no connection"', { skip }, async () => {
  await page.eval(() => {
    const real = window.fetch;
    window.fetch = async (url, ...rest) => (String(url).startsWith('/api/chains')
      ? new Response(JSON.stringify({ entries: [{ watch: null }], groups: [], branchSets: [] }))
      : real(url, ...rest));
    document.getElementById('refresh-all').click();
  });
  await page.waitFor(() => !document.getElementById('auth-banner').hidden);
  const view = await page.eval(() => ({
    offline: !document.getElementById('offline').hidden,
    banner: document.getElementById('auth-banner').textContent,
  }));
  assert.equal(view.offline, false);
  assert.match(view.banner, /^The page failed to draw the data: /);
});

test('the header tooltip shows the time of each stage of the last refresh', { skip }, async () => {
  const title = await page.eval(() => document.getElementById('updated').title);
  assert.match(title, /^groups \d+ ms · branches \d+ ms · lookup \d+ ms · chains \d+ ms · deps \d+ ms · total \d+ ms$/);
});

test('a server error of a lane refresh shows the server message', { skip }, async () => {
  await page.eval(() => {
    const real = window.fetch;
    window.fetch = async (url, ...rest) => (String(url).endsWith('/refresh')
      ? new Response(JSON.stringify({ error: 'watches.json: entry 0 has no "project"' }), { status: 500 })
      : real(url, ...rest));
    document.querySelector('.lane .refresh-button').click();
  });
  await page.waitFor(() => !document.getElementById('auth-banner').hidden);
  assert.equal(await page.eval(() => document.getElementById('auth-banner').textContent), 'watches.json: entry 0 has no "project"');
});

test('the ref picker hides latest tag without tags and active branches without other branches', { skip }, async () => {
  // top/app has only the branch main and no tags.
  await page.eval(new Function(`${laneOf('app')}.querySelector('.ref-picker').click();`));
  await page.waitFor(() => document.querySelector('.ref-menu .ref-group'));
  const items = await page.eval(() => [...document.querySelectorAll('.ref-menu .ref-item, .ref-menu .ref-group')].map((x) => x.textContent));
  assert.deepEqual(items, ['Branches', 'main', 'Tags']);
  assert.doesNotMatch(await page.eval(() => document.querySelector('.ref-menu .ref-list').textContent), /null/);
  // A search that finds nothing does not hide the modes: they depend on the whole project.
  await page.eval(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  await page.eval(new Function(`${laneOf('solo/app')}.querySelector('.ref-picker').click();`));
  await page.waitFor(() => document.querySelector('.ref-menu .ref-group'));
  await page.eval(() => {
    const input = document.querySelector('.ref-menu input');
    input.value = 'zzz';
    input.dispatchEvent(new Event('input'));
  });
  await page.waitFor(() => [...document.querySelectorAll('.ref-menu .ref-note')].length === 2);
  const filtered = await page.eval(() => [...document.querySelectorAll('.ref-menu .ref-item')].map((x) => x.textContent));
  assert.deepEqual(filtered, ['latest tag', 'all active branches · 1 day', 'all active branches · 3 days']);
});

test('the ref picker keeps the mode a lane uses now, even when the project has no tags', { skip }, async () => {
  const other = await startFixtureServer({ watches: [{ id: 'grp', group: 'top', overrides: { 'top/app': { type: 'latest-tag' } } }] });
  try {
    await page.goto(other.url);
    await page.waitFor(() => document.querySelector('.lane') && !document.getElementById('refresh-all').disabled);
    await page.eval(new Function(`${laneOf('app')}.querySelector('.ref-picker').click();`));
    await page.waitFor(() => document.querySelector('.ref-menu .ref-group'));
    const items = await page.eval(() => [...document.querySelectorAll('.ref-menu .ref-item')].map((x) => [x.textContent, x.classList.contains('current')]));
    assert.deepEqual(items, [['latest tag', true], ['main', false]]);
  } finally {
    await other.close();
  }
});

test('the clone node shows the cloned ref and commit, the deploy line only the repo', { skip }, async () => {
  const view = await page.eval(new Function(`
    const lane = ${laneOf('app')};
    const uses = lane.querySelector('.node .uses');
    const target = lane.querySelector('.node.clone-target');
    const meta = target?.querySelector('.node-head .meta');
    return {
      line: uses.querySelector('.uses-text').textContent, href: uses.getAttribute('href'),
      icon: uses.querySelector('.icon')?.className, lineBadge: uses.querySelector('.badge'),
      meta: meta?.textContent, metaTitle: meta?.title,
      badge: target?.querySelector('.node-head .badge')?.title, badgeText: target?.querySelector('.node-head .badge')?.textContent,
    };
  `));
  // The deploy node keeps a short line where the arrow starts.
  assert.equal(view.line, '↳ conf');
  assert.equal(view.href, `https://gitlab.com/top/conf/-/commit/${CONF_CLONED}`);
  assert.match(view.icon, /st-success/);
  assert.equal(view.lineBadge, null);
  // The clone node shows what git clone took: the ref v2 and its commit, not main where its pipeline ran.
  // Like every node: pipeline, ref, duration. The ref is the cloned one; the commit is in the tooltip.
  assert.match(view.meta, /^#\d+ · v2 · /);
  assert.doesNotMatch(view.meta, /c0ffee00/);
  assert.doesNotMatch(view.meta, /main/);
  assert.equal(view.badge, 'changed after deploy: the branch has newer commits');
  assert.equal(view.badgeText, '⚠');
  assert.match(view.metaTitle, /^clones top\/conf branch v2\ncommit c0ffee00/);
  assert.match(view.metaTitle, /\npushed /);
  assert.match(view.metaTitle, /\npipeline #\d+ ran on main/);
});

test('a problem line starts with the problem, so a narrow node still shows it', { skip }, async () => {
  const text = await page.eval(new Function(`return [...document.querySelectorAll('.node .uses.problem')].map((u) => u.textContent);`));
  assert.ok(text.length > 0, 'no problem line');
  for (const t of text) assert.match(t, /^↳ (branch unknown|branch not found|not cloned yet|variable pending|no access)/);
});

test('the pipeline of the cloned commit hangs off the uses row with a violet "git clone" arrow', { skip }, async () => {
  const view = await page.eval(new Function(`
    const lane = ${laneOf('app')};
    const target = [...lane.querySelectorAll('.node')].find((n) => n.querySelector('.repo')?.textContent.includes('conf'));
    const path = lane.querySelector('svg path.clone-edge');
    const label = lane.querySelector('.clone-label');
    const inner = lane.querySelector('.graph-inner').getBoundingClientRect();
    const uses = lane.querySelector('.node .uses').getBoundingClientRect();
    const start = path && path.getAttribute('d').match(/^M(-?[\\d.]+),(-?[\\d.]+)/).slice(1).map(Number);
    return {
      targetClass: target?.className, stroke: path?.getAttribute('stroke'), dash: path?.getAttribute('stroke-dasharray'),
      label: label?.textContent, startY: start?.[1], usesMiddle: uses.top - inner.top + uses.height / 2,
    };
  `));
  assert.match(view.targetClass ?? '', /clone-target/);
  assert.equal(view.stroke, '#8250df');
  assert.equal(view.dash, null);
  assert.equal(view.label, 'git clone');
  assert.ok(Math.abs(view.startY - view.usesMiddle) <= 1, `arrow starts at ${view.startY}, uses row middle ${view.usesMiddle}`);
});

test('the project name of a lane and of an active-branches header links to the project', { skip }, async () => {
  const links = await page.eval(() => [...document.querySelectorAll('.lane .name a.repo-link, .branches-head a.repo-link')]
    .map((a) => [a.textContent, a.getAttribute('href'), a.target]));
  assert.ok(links.some(([text, href, target]) => text === 'solo/app' && href === 'https://gitlab.com/solo/app' && target === '_blank'), JSON.stringify(links));
  assert.ok(links.some(([text, href]) => text === 'web' && /^https:\/\/gitlab\.com\/top\/.+\/web$/.test(href)), JSON.stringify(links));
  // The lane name keeps its text, so search and sorting see the same name.
  assert.deepEqual(await laneNames(), ['✓ app /', '✗ backend /', '◐ web /', '✓ gateway /', '✓ solo/app /']);
});

test('an active-branches header links its project name', { skip }, async () => {
  const other = await startFixtureServer({ watches: [{ id: 'grp', group: 'top', overrides: { 'top/refs/orders': { type: 'active-branches', days: 3 } } }] });
  try {
    await page.goto(other.url);
    await page.waitFor(() => document.querySelector('.branches-head'));
    const link = await page.eval(() => {
      const a = document.querySelector('.branches-head a.repo-link');
      return a && [a.textContent, a.getAttribute('href')];
    });
    assert.deepEqual(link, ['orders', 'https://gitlab.com/top/refs/orders']);
  } finally {
    await other.close();
  }
});

test('a reload keeps the view: folded lanes and subgroups, sort, interval, open hidden list', { skip }, async () => {
  // A hidden project, so the group header has a hidden list to open.
  await page.eval(new Function(`
    window.confirm = () => true;
    [...${laneOf('web')}.querySelectorAll('button')].find((b) => b.textContent === 'hide').click();
  `));
  await page.waitFor(() => [...document.querySelectorAll('.group-head button')].some((b) => b.textContent.startsWith('1 hidden')));
  await page.eval(new Function(`
    [...${laneOf('solo/app')}.querySelectorAll('button')].find((b) => b.textContent === 'collapse').click();
    const refs = [...document.querySelectorAll('.subgroup-head')].find((h) => h.querySelector('.subgroup-name').textContent === 'refs');
    [...refs.querySelectorAll('button')].find((b) => b.textContent === 'collapse').click();
    [...document.querySelectorAll('.group-head button')].find((b) => b.textContent.startsWith('1 hidden')).click();
    const sort = document.getElementById('sort');
    sort.value = 'name';
    sort.dispatchEvent(new Event('change'));
    const interval = document.getElementById('interval');
    interval.value = '0';
    interval.dispatchEvent(new Event('change'));
  `));
  // No search here: a search ignores folds, so gateway hidden means the refs subgroup is folded.
  const view = () => page.eval(new Function(`return {
    soloCollapsed: !!${laneOf('solo/app')}?.querySelector('.lane-line'),
    gatewayShown: !!${laneOf('gateway')},
    sort: document.getElementById('sort').value,
    interval: document.getElementById('interval').value,
    hiddenList: [...document.querySelectorAll('.hidden-item span')].map((s) => s.textContent),
    names: [...document.querySelectorAll('.lane .name')].map((n) => n.textContent.trim()),
  };`));
  const before = await view();
  assert.deepEqual(before, {
    soloCollapsed: true, gatewayShown: false, sort: 'name', interval: '0',
    hiddenList: ['e2e/inner/web'], names: ['✓ solo/app /', '✓ app /', '✗ backend /'],
  });
  await page.reload();
  await settled();
  assert.deepEqual(await view(), before);
});

test('a reload in the same tab keeps the search, a new tab starts without it', { skip }, async () => {
  await page.eval(() => {
    const search = document.getElementById('search');
    search.value = 'app';
    search.dispatchEvent(new Event('input'));
  });
  const view = () => page.eval(() => ({
    search: document.getElementById('search').value,
    names: [...document.querySelectorAll('.lane .name')].map((n) => n.textContent.trim()),
  }));
  const before = await view();
  assert.deepEqual(before, { search: 'app', names: ['✓ app /', '✓ solo/app /'] });
  await page.reload();
  await settled();
  assert.deepEqual(await view(), before);
  // A new tab has its own sessionStorage: the page opens without a filter.
  const other = await browser.newPage();
  try {
    await other.goto(server.url);
    await other.waitFor(() => document.querySelector('.lane') && !document.getElementById('refresh-all').disabled);
    assert.equal(await other.eval(() => document.getElementById('search').value), '');
  } finally {
    await other.ws.close();
  }
});

test('a snapshot draws at once, and the header says so until fresh data replaces it', { skip }, async () => {
  // The server of beforeEach wrote its snapshot after the first refresh.
  await server.snapshotWritten();
  const { snapshot } = await readSnapshot(server.snapshotPath, { gitlabUrl: 'https://gitlab.com' });
  let release;
  const hold = new Promise((r) => { release = r; });
  const second = await startFixtureServer({ snapshot, hold });
  try {
    await page.goto(second.url);
    const text = await page.waitFor(() => {
      const t = document.getElementById('updated').textContent;
      return document.querySelector('.lane') && t.startsWith('data from') && t;
    });
    assert.match(text, /^data from \d\d:\d\d · updating…$/);
    assert.equal(await page.eval(() => document.querySelector('.snapshot-banner, #snapshot-banner')), null);
    assert.equal(await page.eval(() => document.getElementById('refresh-all').disabled), true);
    release();
    const after = await page.waitFor(() => {
      const t = document.getElementById('updated').textContent;
      return t.startsWith('updated') && !document.getElementById('refresh-all').disabled && t;
    });
    assert.match(after, /^updated \d\d:\d\d:\d\d · \d+ requests$/);
    assert.ok((await laneNames()).length > 0);
  } finally {
    release();
    await second.close();
  }
});

test('a rejected token after a snapshot answer leaves no snapshot text in the header', { skip }, async () => {
  await server.snapshotWritten();
  const { snapshot } = await readSnapshot(server.snapshotPath, { gitlabUrl: 'https://gitlab.com' });
  let release;
  const hold = new Promise((r) => { release = r; });
  const second = await startFixtureServer({ snapshot, hold });
  try {
    await page.goto(second.url);
    await page.waitFor(() => document.getElementById('updated').textContent.startsWith('data from'));
    second.control.authFail = true;
    release();
    await page.waitFor(() => !document.getElementById('auth-banner').hidden);
    const updated = await page.eval(() => {
      const u = document.getElementById('updated');
      return { text: u.textContent, title: u.title };
    });
    assert.match(updated.text, /^updated \d\d:\d\d:\d\d$/);
    assert.equal(updated.title, '');
  } finally {
    release();
    await second.close();
  }
});

test('a stub node shows its whole text and names it in the tooltip', async () => {
  const stub = await page.eval(new Function(`
    const n = ${laneOf('gateway')}.querySelector('.node.stub');
    return { title: n.title, overflow: n.scrollHeight - n.clientHeight, meta: n.querySelector('.meta').textContent };
  `));
  assert.equal(stub.meta, 'the token cannot see this project');
  assert.equal(stub.overflow, 0);
  assert.equal(stub.title, 'No access to the triggered pipeline: the token cannot see this project');
});
