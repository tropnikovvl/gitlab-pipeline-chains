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
