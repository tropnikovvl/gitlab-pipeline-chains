import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { createGitlabClient } from './src/gitlab-client.js';
import { createTagCache } from './src/latest-pipeline.js';
import { createApp } from './src/app.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file: loadConfig reports the missing token.
}

let config;
try {
  config = loadConfig(process.env);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const client = createGitlabClient({ baseUrl: config.gitlabUrl, token: config.token });
const app = createApp({
  config,
  client,
  tagCache: createTagCache(),
  publicDir: fileURLToPath(new URL('./public/', import.meta.url)),
});

http.createServer(app).listen(config.port, '127.0.0.1', () => {
  console.log(`http://localhost:${config.port}`);
});
