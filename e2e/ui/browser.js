// A small headless Chrome driver over the DevTools protocol. No dependencies: Node's built-in
// WebSocket talks to a Chrome that is already installed on the machine.

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export function findChrome() {
  return CANDIDATES.find((p) => existsSync(p)) ?? null;
}

// On CI (CI set and not '', 'false' or '0') a missing Chrome is an error, else the UI tests skip.
export function chromeSkipReason({ chrome, ci }) {
  if (chrome) return false;
  const reason = 'Chrome not found; set CHROME_PATH';
  if (ci && ci !== 'false' && ci !== '0') throw new Error(reason);
  return reason;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits for the DevTools port file. Stops early when Chrome exits.
async function waitForPort(profile, proc, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && proc.exitCode === null && proc.signalCode === null) {
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      if (port) return Number(port);
    } catch {
      // Chrome has not written the file yet.
    }
    await sleep(100);
  }
  return null;
}

class Page {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      const waiter = msg.id && this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  // Runs fn(...args) in the page and returns its JSON value. fn may be async.
  async eval(fn, ...args) {
    const expression = `(${fn})(...${JSON.stringify(args)})`;
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  }

  async goto(url) {
    await this.send('Page.navigate', { url });
    await this.waitFor(() => document.readyState === 'complete');
  }

  async reload() {
    await this.send('Page.reload', {});
    await sleep(100);
    await this.waitFor(() => document.readyState === 'complete');
  }

  // Polls a predicate in the page until it returns a truthy value, then returns that value.
  async waitFor(fn, { timeout = 10_000, args = [] } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await this.eval(fn, ...args).catch(() => null);
      if (value) return value;
      if (Date.now() > end) throw new Error(`waitFor timed out: ${fn}`);
      await sleep(50);
    }
  }
}

export async function launchBrowser({ chrome = findChrome(), portWaitMs = 10_000 } = {}) {
  if (!chrome) throw new Error('Chrome not found. Set CHROME_PATH.');
  const profile = await mkdtemp(join(tmpdir(), 'chains-ui-'));
  const proc = spawn(chrome, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1400,1000',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  // The end of Chrome's stderr goes into the start error, for example a sandbox failure on CI.
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  const port = await waitForPort(profile, proc, portWaitMs);
  if (port === null) {
    proc.kill();
    await new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once('exit', r)));
    await rm(profile, { recursive: true, force: true });
    throw new Error(`Chrome did not open its DevTools port${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
  }

  return {
    async newPage() {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      const target = await res.json();
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
      });
      const page = new Page(ws);
      await page.send('Page.enable');
      await page.send('Runtime.enable');
      return page;
    },
    async close() {
      proc.kill();
      await new Promise((r) => (proc.exitCode !== null ? r() : proc.once('exit', r)));
      await rm(profile, { recursive: true, force: true });
    },
  };
}
