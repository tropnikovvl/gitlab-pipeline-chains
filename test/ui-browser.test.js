import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromeSkipReason, launchBrowser } from '../e2e/ui/browser.js';

const REASON = 'Chrome not found; set CHROME_PATH';

test('chromeSkipReason: Chrome found runs the tests, also on CI', () => {
  assert.equal(chromeSkipReason({ chrome: '/usr/bin/google-chrome', ci: undefined }), false);
  assert.equal(chromeSkipReason({ chrome: '/usr/bin/google-chrome', ci: 'true' }), false);
});

test('chromeSkipReason: no Chrome outside CI skips with a reason', () => {
  for (const ci of [undefined, '', 'false', '0']) {
    assert.equal(chromeSkipReason({ chrome: null, ci }), REASON, `ci=${ci}`);
  }
});

test('chromeSkipReason: no Chrome on CI throws', () => {
  for (const ci of ['true', '1']) {
    assert.throws(() => chromeSkipReason({ chrome: null, ci }), { message: REASON }, `ci=${ci}`);
  }
});

// A fake Chrome: a shell script that never opens a DevTools port.
async function fakeChrome(body) {
  const dir = await mkdtemp(join(tmpdir(), 'fake-chrome-'));
  const path = join(dir, 'chrome');
  await writeFile(path, `#!/bin/sh\necho $$ > ${dir}/pid\n${body}\n`, { mode: 0o755 });
  return { dir, path };
}

test('launchBrowser: a Chrome that exits at start gives its stderr in the error', async (t) => {
  const fake = await fakeChrome('echo "No usable sandbox!" >&2; exit 1');
  t.after(() => rm(fake.dir, { recursive: true, force: true }));
  await assert.rejects(launchBrowser({ chrome: fake.path, portWaitMs: 2000 }), /No usable sandbox!/);
});

test('launchBrowser: a Chrome without a DevTools port is killed', async (t) => {
  const fake = await fakeChrome('exec sleep 60');
  t.after(() => rm(fake.dir, { recursive: true, force: true }));
  await assert.rejects(launchBrowser({ chrome: fake.path, portWaitMs: 2000 }), /did not open its DevTools port/);
  const pid = Number(await readFile(join(fake.dir, 'pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
