export function parseGitlabUrl(url, baseUrl) {
  const fail = () => new Error('Link does not point to a project on ' + baseUrl);
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    throw fail();
  }
  if (u.origin !== new URL(baseUrl).origin) throw fail();
  const [projectPart, rest = ''] = u.pathname.split('/-/');
  // Group pages live under /groups/<path>.
  const project = projectPart.replace(/^\/+|\/+$/g, '').replace(/^groups\//, '');
  if (!project) throw fail();
  const m = rest.match(/^pipelines\/(\d+)/);
  return { project, pipelineId: m ? m[1] : null };
}

// A clone URL gives the project path, or null for another host. It reads the forms
// `gitlab.com/path/to/repo.git`, `https://user:pw@gitlab.com/path/to/repo`, `git@gitlab.com:path/repo.git`
// and `ssh://git@gitlab.com:22/path/repo.git`. $CI_SERVER_URL becomes GITLAB_URL, $CI_SERVER_PROTOCOL its
// protocol, and $CI_SERVER_HOST and $CI_SERVER_FQDN its host.
// A GitLab URL with a path (`https://host/gitlab`) drops that path from the project path.
export function parseCloneUrl(value, gitlabUrl) {
  const base = new URL(gitlabUrl);
  let text = String(value ?? '').trim()
    .replace(/\$\{?CI_SERVER_URL\}?/g, gitlabUrl.replace(/\/+$/, ''))
    .replace(/\$\{?CI_SERVER_PROTOCOL\}?/g, base.protocol.replace(':', ''))
    .replace(/\$\{?CI_SERVER_(HOST|FQDN)\}?/g, base.host)
    // Other variables, such as ${CI_JOB_TOKEN} in the user part, do not matter for the path.
    .replace(/\$\{?\w+\}?/g, 'x');
  if (!text) return null;
  // scp-like SSH, user@host:path, has no scheme and a colon after the host.
  if (!text.includes('://')) {
    // The user has no colon and the host no @, so `user:pw@host/path` is not read as scp.
    const scp = text.match(/^(?:[^@/:]+@)?([^/:@]+):(?!\d+\/)(?![^/]*@)(.+)$/);
    if (scp) text = `ssh://${scp[1]}/${scp[2]}`;
  }
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'https://' + text);
  } catch {
    return null;
  }
  if (u.hostname.toLowerCase() !== base.hostname.toLowerCase()) return null;
  let path = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  const prefix = base.pathname.replace(/^\/+|\/+$/g, '');
  if (prefix) {
    if (!path.startsWith(prefix + '/')) return null;
    path = path.slice(prefix.length + 1);
  }
  return path || null;
}
