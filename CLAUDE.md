# CLAUDE.md

gitlab-pipeline-chains is a local web page that shows GitLab pipeline trigger chains across repositories, like a TeamCity build chain. It runs on one machine for one user, with that user's GitLab token.

## Keep this file current

Every change to the code, the data model, the API, the tests or the commands must update this file in the same change. If you add a feature, a file, an endpoint, a watch type or a GitLab API quirk, write it here. If you remove or rename something, remove or rename it here. A change that leaves this file out of date is not finished.

## Rules

- Write all code, UI text, comments, error messages, test names and docs in English. The superpowers docs under `docs/superpowers/` are git-ignored and stay as they are.
- Use no runtime or dev dependencies. Use Node 26 built-ins only: `node:http`, `fetch`, `WebSocket`, `node:test`.
- Use ES modules (`"type": "module"`).
- Write the failing test first, watch it fail, then write the code (TDD).
- The app only reads from GitLab. It never retries, cancels or starts pipelines. Only `e2e/gitlab/setup.mjs` writes to GitLab.
- If the user asks for a commit or a push, do it. Otherwise do not commit or push.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Checks GitLab access, then starts the server on `http://localhost:3000`. Exits with code 1 on a token that cannot read and on a port in use. Writes log lines to stdout (`LOG_LEVEL=debug` adds every GitLab call and HTTP request). |
| `npm run dev` | Starts the server with `node --watch`. Changes in `server.js` and `src/` restart it. `public/` is read on each request. |
| `npm test` | Runs the unit tests in `test/` |
| `npm run test:ui` | Runs the UI tests in headless Chrome against a fake GitLab |
| `npm run test:ui:live` | Runs the UI tests against the gitlab.com test suites. Needs `GITLAB_TOKEN`. With `E2E_RUN_PIPELINES=1` it also starts the `refs/service` pipelines and checks that the new one is shown after one refresh. |
| `node e2e/gitlab/setup.mjs setup <suite>` | Creates or updates a GitLab test suite (`chains`, `refs`, `clones` or `statuses`). A project name in `suite.json` can hold subgroups (`mixed/failed`); setup creates them. A project without a folder under `projects/` gets no CI file and never has a pipeline: setup logs it and turns Auto DevOps off in new projects. |
| `node e2e/gitlab/setup.mjs run <suite> [project]` | Starts the pipelines of a suite, or only those of one project. A run entry can pass `variables`, and a `bump` entry waits for a pipeline of the run and then commits to a branch. |

## Configuration

- `.env`: `GITLAB_TOKEN` (required, scope `read_api`), `GITLAB_URL` (default `https://gitlab.com`), `PORT` (default 3000), `WATCHES_PATH` (default `watches.json`), `CACHE_SEC` (default 20, 0 turns the cache off): how long a refresh result is kept for all tabs. `LOG_LEVEL` (default `info`): `error`, `warn`, `info` or `debug`. Another value stops the start.
- Clone dependencies in `.env`, all optional: `CLONE_URL_VARIABLE` (default empty, which turns the feature off), for example `ORIGIN_CLONE_URL`. `CLONE_BRANCH_FROM` (default `CI_COMMIT_TAG,RELEASE_REVISION`): the variables that give the cloned branch, first value wins. `CLONE_JOB` (default `deploy` when unset: any job name with the word deploy): a case-insensitive regex on the names of the jobs that clone. Set but empty, it matches no job: every pipeline of a project with the variable gets `uses`, and the clone time is the pipeline `startedAt`, which is earlier than the real clone.
- `watches.json`: the list of watched entries. It is git-ignored. The server reads it on every request, so manual edits work without a restart.
- The browser `localStorage` keeps only view settings, so a page reload shows the same view: folded lanes, groups, subgroups and active-branches projects (`collapsed:*`, `folded:*`), open lists of hidden projects, subgroups and branches (`hiddenOpen:*`), the refresh interval (`refreshSec`) and the sort mode (`sortMode`). The search text is kept in `sessionStorage` (`search`): a reload in the same tab keeps it, a new tab starts without it.

## Files

| File | Responsibility |
|---|---|
| `server.js` | Loads `.env`, builds the logger, the GitLab client and the app, runs the startup check, and listens on 127.0.0.1. Logs `server started`, `listen failed`, `shutting down` (SIGINT, SIGTERM) and `uncaught error`. |
| `src/config.js` | Reads the configuration and makes sure that the token is set |
| `src/log.js` | `createLogger`: one line per event, `<ISO time> <LEVEL> <message> key=value`, to stdout. A value with a space, `=`, a quote or a newline is JSON-quoted. Each text in `secrets` (the token) becomes `***`. `silentLogger` writes nothing. |
| `src/gitlab-url.js` | Parses pipeline, project and group links (including `/groups/...`), and clone URLs (`parseCloneUrl`: HTTPS, SSH `git@host:path`, `$CI_SERVER_HOST`, a `GITLAB_URL` with a path) |
| `src/gitlab-client.js` | REST and GraphQL client with error classes, a 15 s timeout, `Retry-After` on 429, and `stats()`: the request count and the last `RateLimit-Remaining` / `RateLimit-Reset`. With `log`, each call writes a `debug gitlab` line (method, path, status, ms, remaining) or `debug gitlab failed`. |
| `src/latest-pipeline.js` | Finds the name of the latest tag of a project and keeps it for 5 min (`createTagNames`) |
| `src/lookup.js` | Batched GraphQL queries with aliases: `runBatched` (chunks, split on a complexity error), start pipeline lookup of branch and tag lanes, active branches with `rootRef`, branch heads (`lookupHeads`, `HEAD_BATCH` = 12) and the pipeline of a commit on a ref (`lookupShaPipelines`, `SHA_BATCH` = 10) |
| `src/chain.js` | Builds the chain tree through GraphQL (`upstream`, `downstreamPipeline`). `setCloneChildren` puts the pipelines of cloned commits in front of a node's children. `createPipelineSource` loads the pipelines of one refresh in batched Probe and Details queries. |
| `src/pipeline-cache.js` | Full pipelines by `project#iid` with their `updatedAt`, shared by all refreshes; entries unused for 30 min are removed |
| `src/groups.js` | Expands a group watch into member lanes and caches project lists for 5 min |
| `src/branches.js` | Expands active-branches lanes into branch lanes with one batched query. Each branch lane carries its start pipeline (`start`). Keeps the last list of each project as a fallback. |
| `src/variables.js` | Finds the value of a CI/CD variable: the project, then each parent group, nearest first. Keeps every scope result for 1 h (also 404 and 403) and reads at most the budget of the request (`budget()`, 20 for a full refresh). |
| `src/clone-deps.js` | Clone dependencies: for each pipeline node with a job matching `CLONE_JOB` and a project with `CLONE_URL_VARIABLE`, finds the cloned repository, branch and commit, the commit's pipeline and whether the branch moved on. Sets `node.uses`. |
| `src/startup-check.js` | `checkAccess`: at start, makes sure that the token can read GitLab (`/personal_access_tokens/self`, `/user`) and that every watched project and group is visible (one GraphQL query per `ACCESS_BATCH` = 50 paths). Returns `{ fatal }`. |
| `src/watches.js` | Reads `watches.json`, makes sure that every entry is valid, and writes the file atomically |
| `src/app.js` | HTTP routes, the shared chain cache, the rate limit pause (`pauseUntil`), the write queue, the clone dependency stage (`attachDeps`) and the log lines of the app |
| `public/layout.js` | Pure functions used by the page and the tests: layout, summary, header status counts and texts (`countMemberStatus`, `memberStatusParts`), the drawn pipeline status and the labels of jobs that did not run (`pipelineStatus`, `jobWaitLabel`, `depStatus` for the ↳ icon), duplicates, group tree, sorting, search, durations |
| `public/app.js` | The page: rendering, refresh, picker, forms, folding, search and sort |
| `public/index.html`, `public/style.css` | Markup and styles |
| `test/` | Unit tests. `test/fixtures/pipelines.js` builds GraphQL-shaped pipelines and a fake client. |
| `e2e/ui/` | UI tests: `browser.js` (a Chrome driver over the DevTools protocol), `fixture-server.js` (the real app with a fake GitLab; `top/app` deploys and clones `top/conf`, `top/refs/orders` deploys without a branch, `solo/release` is a `manual` pipeline with a passed deploy and a waiting rollback), `ui.spec.js`, `live.spec.js` |
| `e2e/gitlab/` | Test suites on gitlab.com: `chains/`, `refs/`, `clones/` (a deploy job clones another repository) and `statuses/` (subgroups with every pipeline status and projects without pipelines, for the header status summary; `deploys/` has deploy pipelines with a manual rollback), each with `suite.json` and CI templates |

## Data model: watches.json

```json
[
  { "id": "a1", "project": "group/app", "ref": { "type": "branch", "name": "main" } },
  { "id": "b2", "project": "group/app", "ref": { "type": "tag", "name": "v1.0.0" } },
  { "id": "c3", "project": "group/app", "ref": { "type": "latest-tag" } },
  { "id": "d4", "project": "group/app", "ref": { "type": "active-branches", "days": 3, "excluded": ["old"] } },
  { "id": "e5", "group": "top/sub", "ref": { "type": "latest-tag" },
    "overrides": { "top/sub/app": { "type": "branch", "name": "develop" } },
    "excluded": ["top/sub/legacy", "top/sub/old-subgroup"] }
]
```

- A group watch keeps only the path. Each refresh expands it into lanes, so new projects appear on their own. The ref of a member lane is `overrides[project]`, else the group `ref`, else the default branch.
- `excluded` in a group holds hidden projects and hidden subgroups. A subgroup path hides every project under it.
- Lane ids: a project watch uses its `id`. A group member uses `<groupId>:<projectPath>`. A branch lane uses `<baseId> <branch>`. Git refs cannot contain a space.

## HTTP API

| Route | Purpose |
|---|---|
| `GET /api/watches` | Raw `watches.json` |
| `POST /api/watches` `{ url, ref? }` | Adds a pipeline, project or group link. Returns `{ added, skipped }`. |
| `PATCH /api/watches/:id` `{ ref }` | Changes the ref of a lane. For a group member it writes `overrides`. |
| `DELETE /api/watches/:id` | Removes a watch. For a group member or subgroup path it adds to `excluded`. |
| `POST /api/watches/:id/show` | Removes a path from a group's `excluded` |
| `GET /api/watches/:id/refs?search=` | Branches and tags of a lane's project for the picker |
| `GET /api/chains[?fresh=1]` | `{ entries, groups, branchSets, rateLimitedUntil, gitlabUrl, stats }`. `gitlabUrl` is `GITLAB_URL`, for project links. `fresh=1` skips the cache and the reuse of finished chains, and re-reads group lists and latest tag names. |
| `POST /api/chains/:id/refresh` | Rebuilds one lane now and patches the cached list. Returns `{ entry, rateLimitedUntil, stats }`. |

A pipeline node in a chain can carry clone children: pipeline nodes with `viaClone: true`, `useIndex` (the index of their dep in `uses`) and `cloned` (that dep without `pipeline`), first in `children`. It can carry `uses: [{ project, branch, refType, sha, exact, pushedAt, nearPushAt, committedAt, commitUrl, pipeline: { iid, status, webUrl } | null, changedAfter, checkError, problem }]`: the repository that its clone job cloned. `refType` is `branch` or `tag`. `exact` is true when the commit comes from a push event (`pushedAt`), false when it was picked by commit date (`committedAt`) or when another push event of the ref came within `NEAR_PUSH_MS` (10 s) after the clone start (`nearPushAt`): GitLab writes the event a few seconds after the push. `checkError` is the error of a failed head or commit pipeline check with no earlier answer. `problem` is null or one of `branch unknown`, `branch not found`, `not cloned yet`, `variable pending`, `commit pending`, `<VAR> has several environment scopes and none is *`, `<VAR> is not a link to <host>`, `no access to <project>`, or a GitLab error text.

`stats.gitlabRequests` is the number of GitLab calls that the response cost, counted per response. `stats.ms` of `/api/chains` has the time of each stage: `groups`, `branches`, `lookup`, `chains`, `deps`, `total`; the header tooltip shows it. A cached response repeats the number of the run that built it. The page shows it in the header as `· N requests`.

The server answers only requests with `Host` set to `localhost`, `127.0.0.1` or `[::1]`, and returns 403 otherwise (DNS rebinding). Changes to `watches.json` run one at a time and are written through a temporary file and a rename.

## GitLab facts this code depends on

- Only `trigger:` jobs and API calls with `CI_JOB_TOKEN` link pipelines (`upstream`/`downstreamPipeline`). A project trigger token gives `source: trigger` and no link.
- GraphQL returns `null` both for "no link" and for "no access". `source: pipeline` with a null `upstream` is shown as a hidden upstream stub. A successful bridge without a downstream is shown as a no-access stub.
- Bridge jobs have `webPath: null`. Their link comes from `detailedStatus.detailsPath`.
- The jobs query uses `retried: false` and is paged with `after`. Each job carries `allowFailure` and `scheduledAt` (null when GitLab gives none) for the page.
- `pipelines?scope=tags` and `scope=branches` return only the newest pipeline of each tag or branch. GraphQL `pipelines(scope: BRANCHES, updatedAfter:)` does the same, and `repository { rootRef }` is the default branch.
- The latest tag comes from push events (`events?action=pushed`, `push_data.ref_type = tag`, `action = created`). Removed tags are skipped. Without events, the tag with the newest commit is used.
- A manual job inside `rules:` gets `allow_failure: false` unless the rule sets it. Such a job blocks the pipeline: the pipeline status is `manual` even after every other job succeeded, and jobs of later stages stay `created` (measured 2026-12-12 in `statuses/deploys`). With `allow_failure: true` the pipeline is `success`. When the deploy fails, a manual rollback in a later stage is `skipped`.
- A job named `pages` makes GitLab add a `pages:deploy` job. Do not use that name in test CI files.
- One GraphQL query can ask many projects through aliases (`l0: project(...) {...} l1: ...`). It counts as one request. With `graphqlPartial`, an error in one alias (its `path[0]`) keeps the data of the others. A missing project is a null alias.
- The GraphQL complexity limit with a token is 250. A query over it fails with a "complexity" message, and `runBatched` splits the batch in two. Measured: 20 lookup aliases cost 183, 12 branch aliases cost 219 (20 cost 363), 25 probe aliases cost 28, 4 full pipelines with 100 jobs cost 247 (231 before `allowFailure` and `scheduledAt` were added to jobs, measured 2026-12-12). Heads aliases (`tree(ref:) { lastCommit }`): 14 cost 241, 20 cost 343. Sha pipeline aliases with two fields (`pipelines(sha:, ref:)` and `pipelines(sha:)`): 10 cost 193, 13 cost 250.
- GitLab changes a pipeline's `updatedAt` on a status change of the pipeline. A job change inside a running pipeline probably does not change it. So only a finished pipeline is reused by `updatedAt`. A retry or a new downstream pipeline makes a finished pipeline run again, which changes its status and its `updatedAt`.
- GraphQL `Pipeline` has no `tag` field (REST has it). `refPath` is `refs/tags/<name>` for a tag pipeline and `refs/heads/<name>` for a branch.
- `pipelines(ref:, first: 1)` gives the newest pipeline of a ref. For a tag lane the query adds `scope: TAGS`, because a branch can have the same name.
- gitlab.com free plan: 100 API requests per minute per user (`burst_traffic_per_user_free_plan`). It is shared with `glab` and every other client of the token.
- CI jobs on gitlab.com need an identity-verified account.
- `GET /personal_access_tokens/self` gives `{ name, active, scopes, expires_at }`. Measured 2026-12-12 on gitlab.com: 200 for a token with `api`, `read_api` and other scopes. A token with only `read_api` was not tested. An expired or revoked token gets 401.
- CI/CD variables: `GET /projects/:id/variables/:key` and `GET /groups/:id/variables/:key` give `{ key, value }`, a 404 when the key is not defined in that scope, and a 403 without the right. GitLab shows variables only to Maintainers and Owners. On 2026-12-12 a token with `read_api` and `api` read a group variable list (200). A token with only `read_api` was not tested: `read_api` covers GET endpoints, so it probably works. A key defined for several environments gives 409; `?filter[environment_scope]=*` reads the `*` one.
- Push events (`events?action=pushed&before=<YYYY-MM-DD>`) give `created_at` and `push_data { ref, ref_type, commit_to, action }`; `action: removed` has `commit_to: null`. `before` excludes its day. The newest push of a branch before a time is its head at that time, also after a rebase or force-push. For an annotated tag `commit_to` is the tag object (measured 2026-12-12: `1e7d3ee…` for commit `16772b2…`); `repository/tags/:name` gives `target` (that object) and `commit.id`.
- `repository { tree(ref:, refType: HEADS) }` reads only the branch; without `refType` a tag with the same name wins. REST `commits?ref_name=refs/heads/<name>` takes a full ref. `git clone -b <name>` takes the branch before a tag of the same name.

## Server behavior

- Startup check (`checkAccess`, before `listen`): costs 2 REST calls and 1 GraphQL call for up to 50 watched paths. The server exits with code 1 when the token gets 401, is not active, or has neither `read_api` nor `api`. It writes a warning and starts when the token expires within 7 days, when `/personal_access_tokens/self` answers 403 or 404 (scopes unknown), when a watched path is a null alias ("not found or no access"), when `watches.json` does not parse, and when GitLab fails, times out or answers 429 ("startup check skipped").
- `/api/chains` is computed once for all tabs and kept for `CACHE_SEC` (20 s), counted from the end of the refresh. While a refresh runs, all requests wait for it, so a refresh slower than the cache time does not start the next one at once. `fresh=1` and a change of `watches.json` start a new refresh at once, which can run next to an older one. Each full refresh has a number, and only the newest one writes the lane state (`lastGood`, `checks`) and prunes it. Lanes of one refresh share loaded pipelines.
- A refresh first finds the start pipeline of every lane in batched lookup queries (`LOOKUP_BATCH` = 20 lanes per query). A latest-tag lane reads its tag name first; the name is kept for 5 min. Active-branches lanes are read in batched branch queries (`BRANCH_BATCH` = 12 projects per query) on every refresh; their branch lanes need no lookup.
- Finding one lane (lane refresh, ref picker) and a 429 pause reuse the last branch lists and ask GitLab nothing new for them. A failed branch or group read keeps the last list, and a 429 there still starts the pause.
- A lane whose GitLab call fails (timeout, 5xx, a failed batch) keeps its last chain with the label "old data". A 404 still shows its error.
- `stats.gitlabRequests` counts the calls of one response through `AsyncLocalStorage`, so responses that run at the same time do not mix their counts.
- The state of a lane (`lastGood`, `checks`) is dropped when the lane is gone after a full refresh.
- `POST /api/chains/:id/refresh` for an active-branches header id returns 404.
- Before the limit: when the last response says `RateLimit-Remaining` < 20 (`RESERVE`), a refresh builds only running lanes and lanes without a chain until `RateLimit-Reset`. Finished lanes show their last chain as "old data" and cost nothing. Without the headers nothing changes.
- Measured on 2026-12-12 with the live watches (2 test suite groups, 14 lanes, no deploy job, `CLONE_URL_VARIABLE=ORIGIN_CLONE_URL`): 11 requests for the first refresh, 1 for the next two; `stats.ms.deps` 0 to 1 ms. A refresh with real clone deps is not measured yet.
- Measured on 2026-12-11 with the live watches (2 groups, 22 lanes): before batching a refresh cost 61 requests, then 51. After: 16 for the first refresh, 2 for the next (1 lookup, 1 branch query).
- After a 429 the server stops calling GitLab until `Retry-After`. Lanes then show the last good data with the label "old data".
- Pipelines are cached by `updatedAt`. A refresh probes the finished known pipelines of each lane (its last chain from the same start pipeline) in one batched Probe query (`PROBE_BATCH` = 25). It loads in full, in Details queries (`DETAIL_BATCH` = 4), the new and changed ones and every pipeline in an active status. The start pipeline's `updatedAt` comes from the lookup, so it needs no probe. `fresh=1` and the lane refresh load every pipeline in full.
- Active statuses (`ACTIVE_STATUSES` in `src/chain.js`): `created`, `waiting_for_resource`, `preparing`, `pending`, `running`, `scheduled`, `canceling`.
- A finished chain (no pipeline or trigger in an active status) is reused without any probe for 5 min (`FINISHED_RECHECK_MS`), while its start pipeline keeps the same iid and `updatedAt`. `fresh=1` and the lane refresh skip the reuse. A retried child of a finished chain shows up within 5 min.
- Calls of all lanes in one turn of the event loop go into one batch. Children of one node load together. The walk up to the root, job pages over 100 and event pages load one after another.
- Clone dependencies (only with `CLONE_URL_VARIABLE`): after the chain stage, every pipeline node with a job matching `CLONE_JOB` and a project where the variable is defined gets `uses`. The clone job is the matching job that started last; without a started one, the first match. With an empty `CLONE_JOB` the pipeline stands for the clone job. Clone children of the last refresh are skipped by the deps stage and by `chainRefs`. The clone URL is the variable value from the project, else the nearest parent group. The branch is the first value of `CLONE_BRANCH_FROM`: `CI_COMMIT_TAG` is the ref of a tag pipeline, other names come from `GET /projects/:id/pipelines/:id/variables`. The commit is the `commit_to` of the newest push event of that ref before the clone job `startedAt`, the branch before a tag. Without such an event with a commit in the newest 100 (a removed branch has none), it is `commits?ref_name=refs/heads/<branch>&until=<startedAt>`, else the commit of `refs/tags/<branch>` (`exact: false`). A clone job without `startedAt` gives "not cloned yet" and no call: its branch is shown only when it comes from the tag. A variable scope that answers 403 (a Developer token) is skipped; with no readable value the node gets no `uses`. Only a branch gets a head check; a tag does not move. A tag event whose name has no branch event in the window is checked against `commits?ref_name=refs/heads/<name>&until=` first, because `git clone -b` takes an older branch before the tag. The commit of a tag event comes from `repository/tags/:name` when its `target` is the event's `commit_to`. A commit read within 40 s (`NEAR_PUSH_MS` + 30 s) after the clone start is not kept: its push event can come later.
- Clone dependency caches: variable scopes 1 h (also "not defined", 403 and 409 without `*`), at most 20 variable reads per full refresh (the rest show "variable pending" and resolve in the next refreshes; an expired value is used while the budget is spent), pipeline variables and commits until unused for 30 min (`sweep()` after each full refresh, `CACHE_IDLE_MS`; a 403 for 1 h, other failures for 5 min; a 429 and a 401 are not kept), at most 20 REST calls of pipeline variables, push events and commits by date per full refresh (`CLONE_READS_PER_REFRESH`, every call counts; the rest show "commit pending"), the pipeline of a commit on the cloned ref, else any pipeline of the commit, until it is finished ("no pipeline" is asked again after `FINISHED_RECHECK_MS`). The pipeline of each cloned commit loads in full through the shared pipeline source and becomes a clone child; a finished one is taken from the pipeline cache without a probe for `FINISHED_RECHECK_MS` (`fresh=1` and the lane refresh check it); offline only a pipeline in the pipeline cache is drawn, the branch head for `FINISHED_RECHECK_MS`. `fresh=1` and the lane refresh re-read heads and commit pipelines. All lanes of one refresh share one Heads query batch and one ShaPipelines query batch. Reused finished chains are attached too, so their deps are cheap and pending ones resolve. An error never fails a lane. A 429 or a 401, also inside the Heads or ShaPipelines batch, starts the pause or the auth error; a node whose own resolution hit it keeps its last `uses`. Each request has its own read budgets (`{ left }` objects): a full refresh 20 variable reads and 20 REST calls, a lane refresh 10 and 10 (`LANE_VARIABLE_READS`). Requests that run at the same time do not change each other's budgets. During a 429 pause and in the `RESERVE` saving mode the deps stage makes no call: rebuilt chains get their deps from the caches (`attach(..., { offline: true })`).
- Logs (`log` option of `createApp`, `silentLogger` by default): `info refresh` for each computed full refresh (gen, fresh, lanes, errors, stale, requests, ms and stage ms, remaining, resetAt), never for a cached answer. `info lane refresh` for `POST /api/chains/:id/refresh`. `info watches changed` with `action` `add`, `ref`, `remove` or `show`. These lines come only when a state changes: `warn rate limit pause` (a pause starts, or its end moves 1 s or more later: `PAUSE_LOG_STEP_MS`; never for a shorter `Retry-After`), `info rate limit pause over`, `warn saving requests` and `info saving requests over` (the `RESERVE` mode), `warn lane error` (written only by the newest full refresh or a lane refresh; a new or changed error text of a lane, kept in `laneErrors` and pruned with the lane state. A lane with old data after a timeout or 5xx logs its cause from `staleError`, a non-enumerable field that the page JSON does not get. A rate limit pause has its own line.), `info lane ok`, `error gitlab rejected the token` (once until a newest full refresh with GitLab calls succeeds). `error http error` with the stack for a 500 (also for a thrown value that is not an Error), `warn http error` for a 502, `debug http` for every request.
- The chain walk stops at depth 10. A pipeline reached twice gets a `duplicate` stub.

## Page behavior

- Lanes: one per watch, or per group member, or per active branch. A lane header has the name, the ref picker ▾, a summary, collapse and hide or remove. The project name in a lane header and in an active-branches header is a link to the project in GitLab (`<gitlabUrl>/<project>`, new tab). Graph nodes have a ↻ that refreshes the whole chain of the lane.
- Each group is one framed block (`.group-block`): a gray header, then its tree in `.group-body`. Standalone lanes stay outside the blocks. Each subgroup is a framed block inside its parent too (`.subgroup` with `.subgroup-head` and `.subgroup-body`).
- Groups are drawn as an indented tree of subgroups. Groups, subgroups and active-branches projects fold, and show a status summary: `N passed`, `N failed`, `N running`, `N canceled`, `N skipped`. When every counted lane succeeded, it shows `all passed (N)`. A lane error counts as failed, and so does a lane with a failed pipeline anywhere in its chain (clone children excluded); otherwise its root pipeline gives the status, so the header can say failed while the lane name is green. Lanes shown in another lane do not count. A `manual` root pipeline with passed jobs counts as passed (see below); a lane that waits for a manual job with nothing passed does not count. Every active status (`created`, `waiting_for_resource`, `preparing`, `pending`, `running`, `scheduled`, `canceling`) counts as running. A lane without a pipeline (a project with no pipeline history) does not count either.
- "collapse lanes" in the header turns the graphs of all drawn lanes into one-line rows. Groups stay open. "lanes ▴" / "lanes ▾" in a group, subgroup or active-branches header does the same for the lanes under it. "collapse" in those headers hides the lanes completely.
- Lanes whose chain starts at the same root pipeline are shown once. The kept lane is the one that watches the root project and lists the others ("also covers").
- The ref picker shows "latest tag" only for a project with tags, and "all active branches" only for a project with a branch other than the default one. The first load without a search decides this. The mode that the lane uses now always stays in the list.
- Active branches: a project header, then a lane per branch. The default branch is always first.
- Sort modes: as added, newest first, problems first, name. Sorting works on each level of the tree.
- Search survives a reload in the same tab (`sessionStorage`). Search matches the project, ref, group, every pipeline in the chain and the repositories and branches they clone. All words must match. Folds are ignored while searching.
- Auto refresh does not run while the tab is hidden. When the tab is shown again and the last refresh is older than one interval, a refresh starts at once.
- "no connection to the server" means only that the request failed. A server error shows the server message in the banner. An error while drawing the data shows its message in the banner and goes to the browser console.
- Refresh buttons are disabled while their request runs. The spinner and the faded graph appear only after 200 ms.
- A pipeline node with `uses` shows one line per cloned repository under its header (`USES_H` = 18 px): `↳ <repo> · <branch> @ <sha 8>` with the status icon of the commit's pipeline (the drawn status of its clone node when there is one) and a link to the commit. If the branch has newer commits, the line ends with a "⚠" badge whose tooltip says "changed after deploy". A dep with a problem shows `↳ <problem> · <repo> · <branch>` in gray: the problem goes first, because a 200 px node cuts the end of the line.
- The pipeline of each cloned commit is a child node of the deploy node (`viaClone: true`, `useIndex`), drawn right of it with a violet solid arrow (`#8250df`) from its ↳ line and a "git clone" label, and a violet border. Clone children come before trigger children, so the arrows do not cross. Their own triggers are not followed. They do not count in the lane summary. A dep with a problem has no arrow.
- A clone node shows what git clone took, from `cloned`: its meta line is `#<pipeline> · <cloned ref> · <duration>` like other nodes, with the commit in the tooltip, ⚠ sits in its header, and the tooltip names the ref its own pipeline ran on (often main for the same commit). The deploy node's ↳ line then shows only `↳ <repo>`, where the arrow starts. Without a clone node (no pipeline, or not loaded) the line shows the ref, the commit and ⚠ itself.
- A pipeline with the GitLab status `manual` (a blocking manual job waits, for example a rollback inside `rules:`) is drawn as passed (green ✓) when at least one job succeeded and no job failed (`pipelineStatus`). A failed job with `allowFailure: true` does not count. The node header, the lane name and the group summary use this status, and the node tooltip says `GitLab status: manual`. Without a successful job the pipeline stays gray and uncounted.
- A job that did not run shows a short gray label after its name and the full reason in its tooltip (`jobWaitLabel`): `blocks` (manual, `allowFailure: false`, blocks the pipeline), `optional` (manual, `allowFailure: true`), `manual` (manual, `allowFailure` unknown), `waits` (`created` after blocking manual jobs of earlier stages, named in the tooltip), `at HH:MM` (`scheduled`). GitLab does not give the `rules: if:` condition, so the label cannot name it.
- Durations come from `startedAt`/`finishedAt`. Running ones count up every second on the page.

## Tests

- Unit tests cover every module in `src/` and `public/layout.js`.
- UI tests drive the real page. Check that a new UI test can fail: break the feature on purpose, run the test, then restore.
- Live UI tests expect the `chains` and `refs` suites set up and run once. One run costs about 30 API requests. They print the request count of two refreshes and expect the second to cost at most 5.
