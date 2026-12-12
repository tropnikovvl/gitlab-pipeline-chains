#!/usr/bin/env node
// Creates and runs GitLab test projects for UI tests of the pipeline chains viewer.
// Uses `glab api`, so the glab login is the only credential. No local git commands.
//
//   node e2e/gitlab/setup.mjs setup <suite>   create the subgroup, projects, CI files, branches, tags, trigger tokens,
//                                              group variables, job token allowlists
//   node e2e/gitlab/setup.mjs run <suite> [project]   start the pipelines in the suite's "runs", or only those of one project
//
// A suite is a folder next to this script: <suite>/suite.json and <suite>/projects/<project>/...
// Both commands are safe to repeat. Setup starts no pipelines: its commits carry "[skip ci]".

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PARENT = process.env.E2E_PARENT_GROUP ?? 'tropnikovvl-group';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const RUN_GAP_MS = 3000;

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

function loadSuite(name) {
  if (!name) throw new Error('name a suite: ' + readdirSync(HERE).filter((d) => statSync(join(HERE, d)).isDirectory()).join(', '));
  const dir = join(HERE, name);
  const suite = JSON.parse(readFileSync(join(dir, 'suite.json'), 'utf8'));
  return { ...suite, dir, group: `${PARENT}/${suite.subgroup}` };
}

function ensureGroup(suite) {
  const existing = tryGet(`groups/${enc(suite.group)}`);
  if (existing) return existing;
  const parent = api('GET', `groups/${enc(PARENT)}`);
  console.log(`create group ${suite.group}`);
  return api('POST', 'groups', {
    name: suite.subgroup, path: suite.subgroup, parent_id: parent.id, visibility: 'private',
  });
}

// A project name may hold subgroups, like "mixed/failed". Missing subgroups are created.
function ensureSubgroups(suite, group, dirs) {
  let parent = group;
  let path = suite.group;
  for (const dir of dirs) {
    path = `${path}/${dir}`;
    const existing = tryGet(`groups/${enc(path)}`);
    if (existing) parent = existing;
    else {
      console.log(`create group ${path}`);
      parent = api('POST', 'groups', { name: dir, path: dir, parent_id: parent.id, visibility: 'private' });
    }
  }
  return parent;
}

function ensureProject(suite, group, name) {
  const existing = tryGet(`projects/${enc(`${suite.group}/${name}`)}`);
  if (existing) return existing;
  const dirs = name.split('/');
  const path = dirs.pop();
  const namespace = ensureSubgroups(suite, group, dirs);
  console.log(`create project ${suite.group}/${name}`);
  return api('POST', 'projects', {
    name: path,
    path,
    namespace_id: namespace.id,
    visibility: 'private',
    initialize_with_readme: true,
    default_branch: 'main',
    shared_runners_enabled: true,
    // Auto DevOps would start pipelines in a project without a CI file.
    auto_devops_enabled: false,
  });
}

function listFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

function renderTemplates(suite, name) {
  const root = join(suite.dir, 'projects', name);
  // A project without a folder gets no CI file, so it never has a pipeline.
  if (!existsSync(root)) {
    console.log(`no CI files for ${suite.group}/${name}: the project gets no pipelines`);
    return [];
  }
  return listFiles(root).map((full) => ({
    path: relative(root, full),
    content: readFileSync(full, 'utf8')
      .replaceAll('__GROUP_ENC__', enc(suite.group))
      .replaceAll('__GROUP__', suite.group),
  }));
}

// Commits changed CI files to one branch. "[skip ci]" keeps setup from starting pipelines.
function syncFiles(project, files, branch) {
  const actions = [];
  for (const f of files) {
    const current = tryGet(`projects/${project.id}/repository/files/${enc(f.path)}?ref=${enc(branch)}`);
    if (!current) actions.push({ action: 'create', file_path: f.path, content: f.content });
    else if (Buffer.from(current.content, 'base64').toString('utf8') !== f.content) {
      actions.push({ action: 'update', file_path: f.path, content: f.content });
    }
  }
  if (!actions.length) return;
  console.log(`commit ${actions.length} file(s) to ${project.path_with_namespace} ${branch}`);
  api('POST', `projects/${project.id}/repository/commits`, {
    branch,
    commit_message: 'ci: e2e scenario pipeline [skip ci]',
    actions,
  });
}

function ensureBranch(project, branch) {
  if (tryGet(`projects/${project.id}/repository/branches/${enc(branch)}`)) return;
  console.log(`create branch ${project.path_with_namespace} ${branch}`);
  api('POST', `projects/${project.id}/repository/branches`, { branch, ref: 'main' });
}

// Tags point at the main commit of the moment they are created. A later CI change does not move them.
function ensureTag(project, tag) {
  if (tryGet(`projects/${project.id}/repository/tags/${enc(tag)}`)) return;
  console.log(`create tag ${project.path_with_namespace} ${tag}`);
  api('POST', `projects/${project.id}/repository/tags`, { tag_name: tag, ref: 'main' });
}

// The caller starts the target with a project trigger token, stored in a masked CI variable.
function ensureTriggerToken(target, caller, variable) {
  if (tryGet(`projects/${caller.id}/variables/${variable}`)) return;
  console.log(`create trigger token in ${target.path} and CI variable ${variable} in ${caller.path}`);
  const trigger = api('POST', `projects/${target.id}/triggers`, { description: `e2e: ${caller.path} calls ${target.path}` });
  api('POST', `projects/${caller.id}/variables`, { key: variable, value: trigger.token, masked: true, protected: false });
}

// A visible group CI/CD variable. __GROUP__ in the value becomes the suite group path.
function ensureGroupVariable(suite, group, key, template) {
  const value = template.replaceAll('__GROUP__', suite.group);
  const current = tryGet(`groups/${group.id}/variables/${enc(key)}`);
  if (current?.value === value) return;
  console.log(`${current ? 'update' : 'create'} group variable ${key} in ${suite.group}`);
  if (current) api('PUT', `groups/${group.id}/variables/${enc(key)}`, { value });
  else api('POST', `groups/${group.id}/variables`, { key, value, masked: false, protected: false });
}

// The caller's CI_JOB_TOKEN may clone the target: the target's inbound allowlist names the caller.
function ensureJobTokenAllowed(target, caller) {
  const allowed = api('GET', `projects/${target.id}/job_token_scope/allowlist`) ?? [];
  if (allowed.some((p) => p.id === caller.id)) return;
  console.log(`allow the job token of ${caller.path} in ${target.path}`);
  api('POST', `projects/${target.id}/job_token_scope/allowlist`, { target_project_id: caller.id });
}

// New projects may refuse variables passed when a pipeline starts. Developers may pass them here.
function allowPipelineVariables(project) {
  if (project.ci_pipeline_variables_minimum_override_role === 'developer') return;
  console.log(`allow pipeline variables in ${project.path}`);
  api('PUT', `projects/${project.id}`, { ci_pipeline_variables_minimum_override_role: 'developer' });
}

function setup(suite) {
  const group = ensureGroup(suite);
  const byName = {};
  for (const name of suite.projects) {
    const project = ensureProject(suite, group, name);
    byName[name] = project;
    const files = renderTemplates(suite, name);
    syncFiles(project, files, 'main');
    for (const branch of suite.branches?.[name] ?? []) {
      ensureBranch(project, branch);
      syncFiles(project, files, branch);
    }
    for (const tag of suite.tags?.[name] ?? []) ensureTag(project, tag);
  }
  for (const t of suite.triggerTokens ?? []) ensureTriggerToken(byName[t.target], byName[t.caller], t.variable);
  for (const [key, value] of Object.entries(suite.groupVariables ?? {})) ensureGroupVariable(suite, group, key, value);
  for (const a of suite.jobTokenAllowlist ?? []) ensureJobTokenAllowed(byName[a.target], byName[a.caller]);
  for (const name of suite.pipelineVariables ?? []) allowPipelineVariables(byName[name]);
  console.log(`setup done: https://gitlab.com/${suite.group}`);
}

const FINISHED = new Set(['success', 'failed', 'canceled', 'skipped', 'manual']);

// Waits until a pipeline started by this run stops running, up to 10 minutes.
async function waitFor(project, pipeline) {
  for (let i = 0; i < 60; i += 1) {
    const p = api('GET', `projects/${project.id}/pipelines/${pipeline.id}`);
    if (FINISHED.has(p.status)) return p;
    await sleep(10_000);
  }
  throw new Error(`${project.path_with_namespace} pipeline ${pipeline.id} did not finish in 10 minutes`);
}

// A run entry { bump, ref, after: { project, ref } } waits for the pipeline that this run started
// for `after`, then commits to `bump` on `ref` with "[skip ci]". The branch then has a commit
// newer than the one that the pipeline cloned.
async function bump(suite, r, started) {
  const before = started.get(`${r.after.project}#${r.after.ref}`);
  if (before) await waitFor(before.project, before.pipeline);
  const project = api('GET', `projects/${enc(`${suite.group}/${r.bump}`)}`);
  api('POST', `projects/${project.id}/repository/commits`, {
    branch: r.ref,
    commit_message: 'chore: e2e change after deploy [skip ci]',
    actions: [{ action: tryGet(`projects/${project.id}/repository/files/bump.txt?ref=${enc(r.ref)}`) ? 'update' : 'create', file_path: 'bump.txt', content: `${new Date().toISOString()}\n` }],
  });
  console.log(`${project.path_with_namespace} ${r.ref}: new commit after the deploy`);
}

async function run(suite, only) {
  const runs = only ? suite.runs.filter((r) => (r.project ?? r.bump) === only) : suite.runs;
  const started = new Map();
  for (const [i, r] of runs.entries()) {
    if (i > 0) await sleep(RUN_GAP_MS);
    if (r.bump) {
      await bump(suite, r, started);
      continue;
    }
    const project = api('GET', `projects/${enc(`${suite.group}/${r.project}`)}`);
    // "variables" are passed to the pipeline, like RELEASE_REVISION of a release.
    const variables = Object.entries(r.variables ?? {}).map(([key, value]) => ({ key, value }));
    const p = api('POST', `projects/${project.id}/pipeline`, { ref: r.ref, ...(variables.length ? { variables } : {}) });
    started.set(`${r.project}#${r.ref}`, { project, pipeline: p });
    // "cancel": true stops the pipeline right after the start, for a canceled status.
    if (r.cancel) {
      await sleep(RUN_GAP_MS);
      api('POST', `projects/${project.id}/pipelines/${p.id}/cancel`);
    }
    console.log(`${project.path_with_namespace} ${r.ref}: ${p.web_url}${r.cancel ? ' (canceled)' : ''}`);
  }
}

const [command, suiteName, onlyProject] = process.argv.slice(2);
try {
  if (command === 'setup') setup(loadSuite(suiteName));
  else if (command === 'run') await run(loadSuite(suiteName), onlyProject);
  else {
    console.error('usage: node e2e/gitlab/setup.mjs setup <suite> | run <suite> [project]');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
