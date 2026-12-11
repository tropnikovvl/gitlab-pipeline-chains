#!/usr/bin/env node
// Creates and runs GitLab test projects for UI tests of the pipeline chains viewer.
// Uses `glab api`, so the glab login is the only credential. No local git commands.
//
//   node e2e/gitlab/setup.mjs setup   create the group, projects, CI files, trigger token, tags
//   node e2e/gitlab/setup.mjs run     start a fresh set of pipelines for every scenario
//
// Both commands are safe to repeat.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PARENT = process.env.E2E_PARENT_GROUP ?? 'tropnikovvl-group';
const SUBGROUP = process.env.E2E_SUBGROUP ?? 'pipeline-chains-e2e';
const GROUP = `${PARENT}/${SUBGROUP}`;
// Leaves first, so that trigger targets exist before the projects that trigger them.
const PROJECTS = ['notify', 'docs', 'deploy', 'backend', 'monorepo', 'frontend', 'legacy'];
const TAGS = ['v1.0.0', 'v1.1.0'];
const TEMPLATES = fileURLToPath(new URL('./projects/', import.meta.url));

const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function api(method, path, body) {
  const args = ['api', '--method', method, path];
  let input;
  if (body !== undefined) {
    args.push('-H', 'Content-Type: application/json', '--input', '-');
    input = JSON.stringify(body);
  }
  try {
    const out = execFileSync('glab', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    return out.trim() ? JSON.parse(out) : null;
  } catch (e) {
    const text = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim();
    const err = new Error(`${method} ${path} failed: ${text}`);
    err.notFound = /404/.test(text);
    throw err;
  }
}

function tryGet(path) {
  try {
    return api('GET', path);
  } catch (e) {
    if (e.notFound) return null;
    throw e;
  }
}

function ensureGroup() {
  const existing = tryGet(`groups/${enc(GROUP)}`);
  if (existing) return existing;
  const parent = api('GET', `groups/${enc(PARENT)}`);
  console.log(`create group ${GROUP}`);
  return api('POST', 'groups', { name: SUBGROUP, path: SUBGROUP, parent_id: parent.id, visibility: 'private' });
}

function ensureProject(group, name) {
  const existing = tryGet(`projects/${enc(`${GROUP}/${name}`)}`);
  if (existing) return existing;
  console.log(`create project ${GROUP}/${name}`);
  return api('POST', 'projects', {
    name,
    path: name,
    namespace_id: group.id,
    visibility: 'private',
    initialize_with_readme: true,
    default_branch: 'main',
    shared_runners_enabled: true,
  });
}

function listFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

function renderTemplates(name) {
  const root = join(TEMPLATES, name);
  return listFiles(root).map((full) => ({
    path: relative(root, full),
    content: readFileSync(full, 'utf8')
      .replaceAll('__GROUP_ENC__', enc(GROUP))
      .replaceAll('__GROUP__', GROUP),
  }));
}

// Commits changed CI files. "[skip ci]" keeps setup from starting pipelines; `run` starts them.
function syncFiles(project, files) {
  const actions = [];
  for (const f of files) {
    const current = tryGet(`projects/${project.id}/repository/files/${enc(f.path)}?ref=main`);
    if (!current) actions.push({ action: 'create', file_path: f.path, content: f.content });
    else if (Buffer.from(current.content, 'base64').toString('utf8') !== f.content) {
      actions.push({ action: 'update', file_path: f.path, content: f.content });
    }
  }
  if (!actions.length) return;
  console.log(`commit ${actions.length} file(s) to ${project.path_with_namespace}`);
  api('POST', `projects/${project.id}/repository/commits`, {
    branch: 'main',
    commit_message: 'ci: e2e scenario pipeline [skip ci]',
    actions,
  });
}

// legacy starts notify with a project trigger token, stored as a masked CI variable.
function ensureTriggerToken(notify, legacy) {
  if (tryGet(`projects/${legacy.id}/variables/NOTIFY_TRIGGER_TOKEN`)) return;
  console.log('create trigger token in notify and CI variable in legacy');
  const trigger = api('POST', `projects/${notify.id}/triggers`, { description: 'e2e: legacy calls notify' });
  api('POST', `projects/${legacy.id}/variables`, {
    key: 'NOTIFY_TRIGGER_TOKEN',
    value: trigger.token,
    masked: true,
    protected: false,
  });
}

function tagPipelinesThatRan(project, tag) {
  return api('GET', `projects/${project.id}/pipelines?scope=tags&ref=${enc(tag)}&per_page=20`)
    .filter((p) => p.status !== 'skipped');
}

// Each tag needs one pipeline that ran. The tag push pipeline is skipped by "[skip ci]" in the commit.
async function ensureTags(frontend) {
  for (const tag of TAGS) {
    if (!tryGet(`projects/${frontend.id}/repository/tags/${enc(tag)}`)) {
      console.log(`create tag ${tag}`);
      api('POST', `projects/${frontend.id}/repository/tags`, { tag_name: tag, ref: 'main' });
      await sleep(5000);
    }
    if (!tagPipelinesThatRan(frontend, tag).length) {
      console.log(`start pipeline for tag ${tag}`);
      api('POST', `projects/${frontend.id}/pipeline`, { ref: tag });
      await sleep(3000);
    }
  }
}

function projects() {
  return Object.fromEntries(PROJECTS.map((name) => [name, api('GET', `projects/${enc(`${GROUP}/${name}`)}`)]));
}

async function setup() {
  const group = ensureGroup();
  const byName = {};
  for (const name of PROJECTS) {
    byName[name] = ensureProject(group, name);
    syncFiles(byName[name], renderTemplates(name));
  }
  ensureTriggerToken(byName.notify, byName.legacy);
  await ensureTags(byName.frontend);
  console.log(`setup done: https://gitlab.com/${GROUP}`);
}

function startPipeline(project, ref) {
  const p = api('POST', `projects/${project.id}/pipeline`, { ref });
  console.log(`${project.path_with_namespace} ${ref}: ${p.web_url}`);
}

function run() {
  const p = projects();
  startPipeline(p.backend, 'main');
  startPipeline(p.monorepo, 'main');
  startPipeline(p.legacy, 'main');
  // Rerun the old tag after the newer one: the viewer must still pick v1.1.0.
  startPipeline(p.frontend, TAGS[0]);
}

const command = process.argv[2];
if (command === 'setup') await setup();
else if (command === 'run') run();
else {
  console.error('usage: node e2e/gitlab/setup.mjs setup|run');
  process.exit(2);
}
