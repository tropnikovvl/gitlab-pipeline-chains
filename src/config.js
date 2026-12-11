export function loadConfig(env) {
  const token = (env.GITLAB_TOKEN ?? '').trim();
  if (!token) throw new Error('GITLAB_TOKEN is not set in .env');
  // How long a refresh result is kept for all tabs, in seconds. 0 computes every request.
  const cacheSec = env.CACHE_SEC === undefined || env.CACHE_SEC === '' ? 20 : Number(env.CACHE_SEC);
  if (!Number.isFinite(cacheSec) || cacheSec < 0) throw new Error('CACHE_SEC must be a number of seconds, 0 or more');
  return {
    token,
    gitlabUrl: (env.GITLAB_URL || 'https://gitlab.com').replace(/\/+$/, ''),
    port: env.PORT ? Number(env.PORT) : 3000,
    watchesPath: env.WATCHES_PATH ?? 'watches.json',
    cacheSec,
  };
}
