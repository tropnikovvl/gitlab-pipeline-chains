// UI tests: the real page in headless Chrome against the real server with a fake GitLab.
// Run with `npm run test:ui`. Needs Google Chrome or Chromium (CHROME_PATH to override).

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, findChrome } from './browser.js';
import { startFixtureServer } from './fixture-server.js';

const skip = findChrome() ? false : 'Chrome not found; set CHROME_PATH';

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
    return first.classList.contains('group-head') ? 'group' : first.querySelector('.name').textContent.trim();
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
