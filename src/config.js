export function loadConfig(env) {
  const token = (env.GITLAB_TOKEN ?? '').trim();
  if (!token) throw new Error('GITLAB_TOKEN is not set in .env');
  return {
    token,
    gitlabUrl: (env.GITLAB_URL || 'https://gitlab.com').replace(/\/+$/, ''),
    port: env.PORT ? Number(env.PORT) : 3000,
    watchesPath: env.WATCHES_PATH ?? 'watches.json',
  };
}
