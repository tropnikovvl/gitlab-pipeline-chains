import { LOG_LEVELS } from './log.js';

export function loadConfig(env) {
  const token = (env.GITLAB_TOKEN ?? '').trim();
  if (!token) throw new Error('GITLAB_TOKEN is not set in .env');
  // How long a refresh result is kept for all tabs, in seconds. 0 computes every request.
  const cacheSec = env.CACHE_SEC === undefined || env.CACHE_SEC === '' ? 20 : Number(env.CACHE_SEC);
  if (!Number.isFinite(cacheSec) || cacheSec < 0) throw new Error('CACHE_SEC must be a number of seconds, 0 or more');
  // Clone dependencies: the CI/CD variable that holds the clone URL. Empty turns the feature off.
  const variable = (env.CLONE_URL_VARIABLE ?? '').trim() || null;
  const branchFrom = (env.CLONE_BRANCH_FROM || 'CI_COMMIT_TAG,RELEASE_REVISION')
    .split(',').map((s) => s.trim()).filter(Boolean);
  // CLONE_JOB unset: any job with the word deploy in its name (deploy-prod, k8s:deploy). A later job
  // such as post-deploy-check then gives the clone time. Set but empty: no job match, the pipeline
  // start is the clone time.
  let jobPattern = null;
  const job = env.CLONE_JOB === undefined ? 'deploy' : env.CLONE_JOB.trim();
  if (job) {
    try {
      jobPattern = new RegExp(job, 'i');
    } catch {
      throw new Error('CLONE_JOB is not a valid regular expression');
    }
  }
  const logLevel = (env.LOG_LEVEL ?? '').trim() || 'info';
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
  return {
    token,
    gitlabUrl: (env.GITLAB_URL || 'https://gitlab.com').replace(/\/+$/, ''),
    port: env.PORT ? Number(env.PORT) : 3000,
    watchesPath: env.WATCHES_PATH ?? 'watches.json',
    // The state of the last refresh, read at start so the first page has data at once.
    snapshotPath: env.SNAPSHOT_PATH || 'snapshot.json',
    cacheSec,
    logLevel,
    clone: { variable, branchFrom, jobPattern },
  };
}
