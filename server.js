import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { createGitlabClient } from './src/gitlab-client.js';
import { createApp } from './src/app.js';
import { createLogger } from './src/log.js';
import { checkAccess } from './src/startup-check.js';
import { readWatches } from './src/watches.js';
import { readSnapshot } from './src/snapshot.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file: loadConfig reports the missing token.
}

let config;
try {
  config = loadConfig(process.env);
} catch (e) {
  // The logger needs the configuration, so this error goes out as plain text.
  console.error(e.message);
  process.exit(1);
}

const log = createLogger({ level: config.logLevel, secrets: [config.token] });
// A closed stdout pipe (`npm start | head`) must not stop the server: log lines are then lost.
process.stdout.on('error', () => {});

process.on('uncaughtException', (e) => {
  log.error('uncaught error', { err: e, stack: e?.stack });
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  log.error('uncaught error', { err: e, stack: e?.stack });
  process.exit(1);
});

const client = createGitlabClient({ baseUrl: config.gitlabUrl, token: config.token, log });

// The check reads watches.json once. A file that does not parse only gives a warning.
const watches = await readWatches(config.watchesPath).catch((e) => e);
const { fatal } = await checkAccess({ client, watches, log, gitlabUrl: config.gitlabUrl });
if (fatal) {
  log.error('startup check failed', { reason: fatal });
  process.exit(1);
}

// The state of the last run: the first page gets it at once. A bad file only gives a warning.
const read = await readSnapshot(config.snapshotPath, { gitlabUrl: config.gitlabUrl });
if (read.ignored) log.warn('snapshot ignored', { reason: read.ignored, path: config.snapshotPath });

const app = createApp({
  config,
  client,
  snapshot: read.snapshot ?? null,
  snapshotPath: config.snapshotPath,
  publicDir: fileURLToPath(new URL('./public/', import.meta.url)),
  cacheMs: config.cacheSec * 1000,
  log,
});

const server = http.createServer(app);
server.on('error', (e) => {
  log.error('listen failed', { err: e, port: config.port });
  process.exit(1);
});
server.listen(config.port, '127.0.0.1', () => {
  log.info('server started', {
    url: `http://localhost:${config.port}`,
    gitlab: config.gitlabUrl,
    node: process.version,
    pid: process.pid,
    watches: config.watchesPath,
    snapshot: config.snapshotPath,
    cacheSec: config.cacheSec,
    clone: config.clone.variable && config.clone.jobPattern ? config.clone.variable : 'off',
    logLevel: config.logLevel,
  });
  // The first refresh starts now, so a page opened later finds fresh data sooner.
  app.warm();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log.info('shutting down', { signal });
    process.exit(0);
  });
}
