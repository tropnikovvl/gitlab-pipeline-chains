import { LOG_LEVELS } from './log.js';

// The default of each .env variable. An unset or blank variable gets its default.
const DEFAULTS = {
  gitlabUrl: 'https://gitlab.com',
  port: 3000,
  watchesPath: 'watches.json',
  // The state of the last refresh, read at start so the first page has data at once.
  snapshotPath: 'snapshot.json',
  // How long a refresh result is kept for all tabs, in seconds. 0 computes every request.
  cacheSec: 20,
  logLevel: 'info',
  // Clone dependencies: the CI/CD variable that holds the clone URL. null turns the feature off.
  cloneVariable: null,
  cloneBranchFrom: ['CI_COMMIT_TAG', 'RELEASE_REVISION'],
  // The regex on the names of the jobs that clone. null turns the feature off.
  cloneJob: null,
};

// The trimmed value, or def when the variable is unset or blank.
function readText(env, name, def) {
  const value = (env[name] ?? '').trim();
  return value === '' ? def : value;
}

function readNumber(env, name, def, { min = -Infinity, max = Infinity, integer = false, rule } = {}) {
  const text = readText(env, name, null);
  if (text === null) return def;
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${rule}`);
  }
  return value;
}

// A comma-separated list of names. A blank value gives a copy of def.
function readList(env, name, def) {
  const text = readText(env, name, null);
  if (text === null) return [...def];
  const items = text.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) throw new Error(`${name} must list at least one name`);
  return items;
}

// A case-insensitive regular expression, or def when the variable is unset or blank.
function readRegExp(env, name, def) {
  const text = readText(env, name, def);
  if (text === null) return null;
  try {
    return new RegExp(text, 'i');
  } catch {
    throw new Error(`${name} is not a valid regular expression`);
  }
}

// The GitLab link without a trailing slash. A path stays: GitLab can run under one.
function readGitlabUrl(env) {
  const text = readText(env, 'GITLAB_URL', DEFAULTS.gitlabUrl);
  let protocol;
  try {
    protocol = new URL(text).protocol;
  } catch {
    protocol = null;
  }
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('GITLAB_URL must be an http or https link');
  return text.replace(/\/+$/, '');
}

export function loadConfig(env) {
  const token = readText(env, 'GITLAB_TOKEN', '');
  if (!token) throw new Error('GITLAB_TOKEN is not set in .env');
  const gitlabUrl = readGitlabUrl(env);
  const port = readNumber(env, 'PORT', DEFAULTS.port, { min: 1, max: 65535, integer: true, rule: 'a port number from 1 to 65535' });
  const watchesPath = readText(env, 'WATCHES_PATH', DEFAULTS.watchesPath);
  const snapshotPath = readText(env, 'SNAPSHOT_PATH', DEFAULTS.snapshotPath);
  const cacheSec = readNumber(env, 'CACHE_SEC', DEFAULTS.cacheSec, { min: 0, rule: 'a number of seconds, 0 or more' });
  const logLevel = readText(env, 'LOG_LEVEL', DEFAULTS.logLevel);
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
  const variable = readText(env, 'CLONE_URL_VARIABLE', DEFAULTS.cloneVariable);
  const branchFrom = readList(env, 'CLONE_BRANCH_FROM', DEFAULTS.cloneBranchFrom);
  const jobPattern = readRegExp(env, 'CLONE_JOB', DEFAULTS.cloneJob);
  if (variable && !jobPattern) throw new Error('CLONE_JOB must be set when CLONE_URL_VARIABLE is set');
  return {
    token,
    gitlabUrl,
    port,
    watchesPath,
    snapshotPath,
    cacheSec,
    logLevel,
    clone: { variable, branchFrom, jobPattern },
  };
}
