import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, silentLogger } from '../src/log.js';

const lines = [];
const log = (level = 'debug', secrets = []) =>
  createLogger({ level, write: (l) => lines.push(l), now: () => Date.UTC(2026, 11, 12, 10, 0, 0), secrets });

test('writes time, level, message and fields', () => {
  lines.length = 0;
  log().info('refresh', { gen: 3, lanes: 14, fresh: false, skip: undefined });
  assert.deepEqual(lines, ['2026-12-12T10:00:00.000Z INFO  refresh gen=3 lanes=14 fresh=false\n']);
});

test('quotes values with spaces, = and newlines', () => {
  lines.length = 0;
  log().warn('lane error', { err: 'Not found (404): a b', q: 'x=1', s: 'a\nb' });
  assert.equal(lines[0], '2026-12-12T10:00:00.000Z WARN  lane error err="Not found (404): a b" q="x=1" s="a\\nb"\n');
});

test('an Error field is its message', () => {
  lines.length = 0;
  log().error('http error', { err: new Error('boom') });
  assert.match(lines[0], / err=boom\n$/);
});

test('level filters lower levels', () => {
  lines.length = 0;
  const l = log('warn');
  l.info('x');
  l.debug('y');
  l.warn('z');
  l.error('w');
  assert.equal(lines.length, 2);
  assert.equal(l.enabled('info'), false);
  assert.equal(l.enabled('error'), true);
});

test('replaces secrets', () => {
  lines.length = 0;
  log('debug', ['glpat-abc', '']).warn('gitlab failed', { err: 'header glpat-abc rejected' });
  assert.match(lines[0], /err="header \*\*\* rejected"/);
  assert.doesNotMatch(lines[0], /glpat-abc/);
});

test('silentLogger writes nothing and accepts every call', () => {
  silentLogger.error('x', { a: 1 });
  silentLogger.debug('y');
  assert.equal(silentLogger.enabled('error'), false);
});
