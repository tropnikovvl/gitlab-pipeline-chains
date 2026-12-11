// Live UI tests: the page against the real gitlab.com test suites from e2e/gitlab (chains and refs).
// Run with `npm run test:ui:live`. Needs GITLAB_TOKEN in .env, the suites set up and run once,
// and Chrome. One run costs about 30 GitLab API requests.
// With E2E_RUN_PIPELINES=1 one test also starts the pipelines of refs/service on gitlab.com.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { launchBrowser, findChrome } from './browser.js';
import { createApp } from '../../src/app.js';
import { createGitlabClient } from '../../src/gitlab-client.js';

try {
  process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url)));
} catch {
  // No .env: the tests are skipped below.
}

const PARENT = process.env.E2E_PARENT_GROUP ?? 'tropnikovvl-group';
const REFS = `${PARENT}/pipeline-chains-refs`;
const CHAINS = `${PARENT}/pipeline-chains-e2e`;

const skip = (!process.env.GITLAB_TOKEN && 'GITLAB_TOKEN is not set')
  || (!findChrome() && 'Chrome not found; set CHROME_PATH')
  || false;

let browser;
let server;
let base;
let dir;
let page;

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), 'chains-live-'));
  const watchesPath = join(dir, 'watches.json');
  await writeFile(watchesPath, JSON.stringify([
    { id: 'refs', group: REFS },
    { id: 'chains', group: CHAINS },
    { id: 'feature', project: `${REFS}/gateway`, ref: { type: 'branch', name: 'feature/checkout' } },
    { id: 'tag', project: `${REFS}/gateway`, ref: { type: 'latest-tag' } },
    { id: 'ok', project: `${REFS}/service`, ref: { type: 'branch', name: 'feature/ok' } },
  ]));
  const gitlabUrl = 'https://gitlab.com';
  const client = createGitlabClient({ baseUrl: gitlabUrl, token: process.env.GITLAB_TOKEN });
  const publicDir = fileURLToPath(new URL('../../public/', import.meta.url));
  // No response cache: every /api/chains request of a test is a real refresh.
  server = http.createServer(createApp({ config: { gitlabUrl, watchesPath }, client, publicDir, cacheMs: 0 }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${server.address().port}`;
  browser = await launchBrowser();
  page = await browser.newPage();
  await page.goto(`${base}/`);
  await page.waitFor(() => document.querySelector('.lane') && !document.getElementById('refresh-all').disabled, { timeout: 60_000 });
});

after(async () => {
  await page?.ws.close();
  await browser?.close();
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(r) : r()));
  if (dir) await rm(dir, { recursive: true, force: true });
});

// Projects of every pipeline node in a lane, in drawing order, and the labels of its stubs.
function lane(match) {
  return page.eval((m) => {
    const l = [...document.querySelectorAll('.lane')].find((x) => {
      const name = x.querySelector('.name').getAttribute('title') ?? '';
      const ref = x.querySelector('.ref-picker')?.textContent ?? '';
      return name.endsWith(m.project) && ref.startsWith(m.ref);
    });
    if (!l) return null;
    return {
      nodes: [...l.querySelectorAll('.node:not(.stub) .repo')].map((r) => `${r.getAttribute('title').split('/').pop()} ${r.closest('.node').querySelector('.meta').textContent.split(' · ')[1]}`),
      stubs: [...l.querySelectorAll('.node.stub .label')].map((s) => s.textContent.trim()),
      also: l.querySelector('.also')?.textContent ?? null,
    };
  }, match);
}

test('refs: gateway main fans out to payments and orders, both reach notifications (a diamond)', { skip }, async () => {
  const l = await lane({ project: '/gateway', ref: 'main' });
  assert.ok(l, 'gateway / main lane is shown');
  assert.equal(l.nodes[0], 'gateway main');
  for (const n of ['payments main', 'orders main']) assert.ok(l.nodes.includes(n), n);
  assert.equal(l.nodes.filter((n) => n === 'notifications main').length, 2);
  assert.match(l.also, /orders \/ main/);
});

test('refs: a feature branch calls the same branch in orders, main in payments, and a missing branch fails', { skip }, async () => {
  const l = await lane({ project: '/gateway', ref: 'feature/checkout' });
  assert.ok(l, 'gateway / feature/checkout lane is shown');
  assert.ok(l.nodes.includes('orders feature/checkout'));
  assert.ok(l.nodes.includes('payments main'));
  assert.ok(l.stubs.some((s) => s.includes('notifications-same-branch')));
});

test('refs: the latest tag calls release main, which calls infra release/1.x', { skip }, async () => {
  const l = await lane({ project: '/gateway', ref: 'latest tag' });
  assert.ok(l, 'gateway / latest tag lane is shown');
  assert.deepEqual(l.nodes, ['gateway v1.2.0', 'release main', 'infra release/1.x']);
});

test('chains: backend fans out to docs and deploy, the manual trigger to notify did not start', { skip }, async () => {
  const l = await lane({ project: '/backend', ref: 'main' });
  assert.ok(l, 'backend / main lane is shown');
  assert.deepEqual(l.nodes.slice(0, 1), ['backend main']);
  for (const n of ['docs main', 'deploy main']) assert.ok(l.nodes.includes(n), n);
  assert.ok(l.stubs.some((s) => s.includes('trigger-notify')));
});

const chains = async () => (await fetch(`${base}/api/chains`)).json();

test('a second refresh costs at most 5 GitLab requests', { skip }, async () => {
  const first = await chains();
  const second = await chains();
  console.log(`GitLab requests: first refresh ${first.stats.gitlabRequests}, second ${second.stats.gitlabRequests}, lanes ${second.entries.length}`);
  assert.ok(second.stats.gitlabRequests <= 5, `second refresh cost ${second.stats.gitlabRequests}`);
});

const runPipelines = process.env.E2E_RUN_PIPELINES === '1' ? false : 'set E2E_RUN_PIPELINES=1 to start pipelines on gitlab.com';

test('a new pipeline of service feature/ok is shown after one refresh', { skip: skip || runPipelines, timeout: 120_000 }, async () => {
  const iidOf = (body) => Number(body.entries.find((e) => e.watch.id === 'ok').chain.iid);
  const before = iidOf(await chains());
  const setup = fileURLToPath(new URL('../gitlab/setup.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [setup, 'run', 'refs', 'service']);
  assert.ok(iidOf(await chains()) > before);
});
