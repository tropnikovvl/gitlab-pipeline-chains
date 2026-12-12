# GitLab pipeline chains

A local web page that shows GitLab pipeline trigger chains across repositories, like a TeamCity build chain.
For each watched branch or "latest tag", the page shows the latest pipeline, the pipelines it triggered, and the pipeline that triggered it.
Each pipeline shows its jobs and their statuses. The page updates every 30 seconds. It only reads data.

## Run

1. Create a personal access token on gitlab.com with the scope `read_api`.
2. Copy `.env.example` to `.env` and put the token in `GITLAB_TOKEN`.
3. Run `npm start` (Node.js 26 or later, no dependencies).
   For development, run `npm run dev`. Node restarts the server when `server.js` or a file in `src/` changes.
4. Open http://localhost:3000 and click "+ add". Paste a link to a pipeline, a project or a group. A group link adds every project in the group and its subgroups. The server reads the project list again every 5 minutes, so new projects appear on their own. Projects and subgroups of a group can be hidden and shown again.
   A pipeline link watches the branch of that pipeline, or the latest tag if the pipeline ran for a tag. A project link watches the default branch.

The list of watched entries is stored in `watches.json`. You can edit this file by hand.

## Clone dependencies

A deploy job can run `git clone` of another repository inside a container, for example a configs repository. GitLab does not link the two pipelines. The page can still show which commit the deploy used.

1. Set `CLONE_URL_VARIABLE` in `.env` to the name of the CI/CD variable that holds the clone URL, for example `ORIGIN_CLONE_URL`. Its value has the form `gitlab.com/path/to/repo.git`. The feature is off while this setting is empty.
2. If needed, set `CLONE_BRANCH_FROM`. The default is `CI_COMMIT_TAG,RELEASE_REVISION`: a tag pipeline clones its tag, another pipeline clones the branch in its pipeline variable `RELEASE_REVISION`.
3. If needed, set `CLONE_JOB`, a case-insensitive regular expression on job names, for example `^(deploy|release)$`. The default is `deploy`: any job with the word deploy in its name, such as `deploy-prod` or `k8s:deploy`. The page takes the matching job that started last, so a later job such as `post-deploy-check` gives a later clone time. Anchor the expression, for example `^deploy$`, to avoid that. If you set it empty (`CLONE_JOB=`), the page matches no job: every pipeline of a project with the variable gets a line, and the clone time is the start of the pipeline. A push between the pipeline start and the real clone then gives a wrong commit.

The page reads the variable from the project, else from the nearest parent group. The commit is the head of the branch at the start of the clone job, from the push events of the cloned project. If no push event is found, the page takes the last commit by date and says so in the tooltip. A push event within 10 seconds after the clone start can be a push that the clone already took; the tooltip says so. A node then shows a line `↳ <repo> · <branch> @ <commit>` with the status of the commit's pipeline. A violet "git clone" arrow goes from this line to that pipeline, drawn like a triggered pipeline. A "⚠" at the end of the line means that the branch has newer commits ("changed after deploy" in its tooltip).

GitLab shows CI/CD variables only to Maintainers and Owners. The page skips a project or group that the token cannot read and looks at the next parent group. If no readable scope has the variable, the node shows no line. The page reads only the variable named in the setting, at most 20 scopes per refresh, and keeps each result for 1 hour.

## Limits

GitLab links two pipelines only when the trigger uses the `trigger:` keyword or the API with `CI_JOB_TOKEN`.
A pipeline started with a project trigger token is shown as its own chain, with the mark "started by trigger token".

gitlab.com allows 100 API requests per minute per user on the free plan, shared by every client of the token.
The page asks GitLab in batched GraphQL queries. It loads a finished pipeline again only when it changed, and a running one on every refresh.
A finished chain is checked again after 5 minutes, and a hidden browser tab does not refresh.
The header shows how many GitLab requests the last refresh cost.
With 22 lanes of the test suites, the first refresh costs 16 requests and the next one costs 2 (61 and 51 before batching).

## Tests

- `npm test` runs the unit tests.
- `npm run test:ui` opens the page in headless Chrome and drives it against the real server with a fake GitLab. It needs Google Chrome or Chromium. Set `CHROME_PATH` if Chrome is not in the usual place.
- `npm run test:ui:live` checks the page against the gitlab.com test suites in `e2e/gitlab`. It needs `GITLAB_TOKEN` in `.env` and the suites set up and run once. One run costs about 30 GitLab API requests. With `E2E_RUN_PIPELINES=1`, one test also starts the pipelines of `refs/service` on gitlab.com.

The UI tests use no extra packages: they talk to Chrome over the DevTools protocol with the WebSocket client built into Node.
